import type { ReactNode } from "react";
import { ChevronLeft, RefreshCw } from "lucide-react";
import {
  formatBytes,
  shortCid,
  type ConnectionsResponse,
  type DiagnosticsResponse,
  type GlobalConsoleTab,
  type OverviewResponse,
  type StorageResponse,
  type SwarmCatalogEntry,
} from "./model.js";
import type { SwarmSelectionContextValue } from "./swarm-context.js";
import {
  availabilityLabel,
  availabilityTone,
  GLOBAL_VIEW_ITEMS,
} from "./SwarmProfileMenu.js";

function badgeTone(status: string | null | undefined): string {
  const s = (status ?? "unknown").toLowerCase();
  if (s === "ok" || s === "active" || s === "succeeded" || s === "completed") {
    return "badge badge-ok";
  }
  if (
    s === "error" ||
    s === "denied" ||
    s === "failed" ||
    s === "crashed" ||
    s === "conflict"
  ) {
    return "badge badge-danger";
  }
  if (
    s === "detached" ||
    s === "disconnected" ||
    s === "interrupted" ||
    s === "closing" ||
    s === "finalizing" ||
    s === "uncertain" ||
    s === "partial" ||
    s === "prepared" ||
    s === "stale"
  ) {
    return "badge badge-warn";
  }
  return "badge badge-muted";
}

function transportLabel(transport: SwarmCatalogEntry["transport"]): string {
  if (transport === "local") return "本机 local";
  if (transport === "hub") return "Hub";
  return "Legacy";
}

export interface GlobalSystemViewProps {
  readonly tab: GlobalConsoleTab;
  readonly onSelectTab: (tab: GlobalConsoleTab) => void;
  readonly onBackToFiles: () => void;
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly onFocusSwarmSwitcher: () => void;
  readonly overview: OverviewResponse | null;
  readonly connections: ConnectionsResponse | null;
  readonly storage: StorageResponse | null;
  readonly diagnostics: DiagnosticsResponse | null;
  readonly sampledLabel: string;
  readonly staleNotice: boolean;
  readonly busy: boolean;
  readonly hasClient: boolean;
  readonly onManualRefresh: () => void;
  readonly runsContent?: ReactNode;
}

export function GlobalSystemView({
  tab,
  onSelectTab,
  onBackToFiles,
  swarmCtx,
  onFocusSwarmSwitcher,
  overview,
  connections,
  storage,
  diagnostics,
  sampledLabel,
  staleNotice,
  busy,
  hasClient,
  onManualRefresh,
  runsContent,
}: GlobalSystemViewProps) {
  return (
    <div className="global-view-root" data-testid="global-system-view">
      <div className="global-view-header">
        <div className="global-view-header-top">
          <div className="badge-row">
            <button
              type="button"
              className="icon-btn"
              aria-label="返回 Files"
              title="返回 Files"
              onClick={onBackToFiles}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <span className="badge global-scope-badge">
              本机全局范围（不受当前 Swarm 过滤）
            </span>
            <span className="mono meta-time">Sampled: {sampledLabel}</span>
            {staleNotice && (
              <span className="badge badge-warn">
                Showing last known (stale)
              </span>
            )}
          </div>
          <div className="bar-actions">
            <button
              type="button"
              className="icon-btn icon-btn-primary"
              aria-label={
                busy
                  ? "Refreshing…"
                  : tab === "connections"
                    ? "Probe Hubs"
                    : "Refresh"
              }
              title={
                busy
                  ? "Refreshing…"
                  : tab === "connections"
                    ? "Probe Hubs"
                    : "Refresh"
              }
              disabled={!hasClient || busy}
              onClick={onManualRefresh}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div
          className="global-view-tabs"
          role="tablist"
          aria-label="本机全局视图切换"
        >
          {GLOBAL_VIEW_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={
                tab === item.id
                  ? "btn btn-primary btn-sm"
                  : "btn btn-ghost btn-sm"
              }
              onClick={() => {
                onSelectTab(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="global-view-body">
        {tab === "runs" && runsContent}

        {tab === "overview" && (
          <>
            <article
              className="panel swarm-scope-panel"
              aria-label="Current Swarm Scope"
            >
              <header className="panel-head">
                <div className="badge-row">
                  <h2>当前 Swarm 空间</h2>
                  <span className="badge swarm-scope-badge">
                    当前 Swarm 作用域
                  </span>
                </div>
                {swarmCtx.selectionState === "loading" ? (
                  <span className="badge badge-muted">加载状态中…</span>
                ) : swarmCtx.selectedSwarm ? (
                  (() => {
                    const statusLabel = availabilityLabel(
                      swarmCtx.selectedSwarm.availability,
                      swarmCtx.selectedSwarm.transport,
                    );
                    return statusLabel ? (
                      <span
                        className={availabilityTone(
                          swarmCtx.selectedSwarm.availability,
                        )}
                      >
                        {statusLabel}
                      </span>
                    ) : null;
                  })()
                ) : (
                  <span className="badge badge-warn">未选择</span>
                )}
              </header>
              {swarmCtx.selectionState === "loading" ? (
                <p className="muted">
                  正在加载所选空间
                  {swarmCtx.selectedSwarm
                    ? ` ${swarmCtx.selectedSwarm.displayName} `
                    : " "}
                  的最新状态…
                </p>
              ) : swarmCtx.selectedSwarm ? (
                <>
                  <dl className="metric-grid">
                    <div>
                      <dt>空间名称 / 来源</dt>
                      <dd className="swarm-detail-value">
                        {swarmCtx.selectedSwarm.displayName} ·{" "}
                        {transportLabel(swarmCtx.selectedSwarm.transport)}
                      </dd>
                    </div>
                    <div>
                      <dt>身份标识</dt>
                      <dd className="mono swarm-detail-value">
                        {swarmCtx.selectedSwarm.disambiguator}
                      </dd>
                    </div>
                    {swarmCtx.selectedSwarm.url && (
                      <div>
                        <dt>URL</dt>
                        <dd className="mono swarm-detail-value">
                          {swarmCtx.selectedSwarm.url}
                        </dd>
                      </div>
                    )}
                    {swarmCtx.selectedSwarm.owner && (
                      <div>
                        <dt>Owner</dt>
                        <dd className="mono swarm-detail-value">
                          {swarmCtx.selectedSwarm.owner}
                        </dd>
                      </div>
                    )}
                    {swarmCtx.selectedSwarm.swarmId && (
                      <div>
                        <dt>Swarm ID</dt>
                        <dd className="mono swarm-detail-value">
                          {swarmCtx.selectedSwarm.swarmId}
                        </dd>
                      </div>
                    )}
                    {swarmCtx.selectedSwarm.transport === "hub" && (
                      <>
                        <div>
                          <dt>Last Seq / HEAD</dt>
                          <dd className="mono swarm-detail-value">
                            seq={String(swarmCtx.selectedSwarm.lastSeq ?? "—")}{" "}
                            · {shortCid(swarmCtx.selectedSwarm.lastHeadCid)}
                          </dd>
                        </div>
                        <div>
                          <dt>最近观测时间</dt>
                          <dd className="mono swarm-detail-value">
                            {swarmCtx.selectedSwarm.observedAt ?? "尚未观测"}
                          </dd>
                        </div>
                      </>
                    )}
                  </dl>
                  {swarmCtx.selectedSwarm.transport === "local" && (
                    <p className="footnote">
                      本机空间 · 可用（read: ok / write:
                      ok）。仅影响当前视口浏览范围，不修改 CLI 默认值。
                    </p>
                  )}
                  {swarmCtx.selectedSwarm.transport === "legacy" && (
                    <div className="sub-block">
                      <p className="footnote">
                        该空间属于既有配置 URL 登记来源（Legacy），当前不支持
                        Hub 主动探测。
                      </p>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={onFocusSwarmSwitcher}
                        >
                          另选空间
                        </button>
                      </div>
                    </div>
                  )}
                  {swarmCtx.selectedSwarm.transport === "hub" && (
                    <div className="sub-block">
                      <div className="badge-row">
                        <span
                          className={badgeTone(
                            swarmCtx.selectedSwarm.reachability,
                          )}
                        >
                          reach:{swarmCtx.selectedSwarm.reachability}
                        </span>
                        <span
                          className={badgeTone(swarmCtx.selectedSwarm.trust)}
                        >
                          trust:{swarmCtx.selectedSwarm.trust}
                        </span>
                        <span
                          className={badgeTone(swarmCtx.selectedSwarm.read)}
                        >
                          read:{swarmCtx.selectedSwarm.read}
                        </span>
                        <span
                          className={badgeTone(swarmCtx.selectedSwarm.write)}
                        >
                          write:{swarmCtx.selectedSwarm.write}
                        </span>
                      </div>
                      {swarmCtx.selectedSwarm.availability === "unobserved" && (
                        <p className="footnote">
                          被动视图不会自动连网探测远端 Hub；请点击「探测连接 /
                          重试」以执行只读验证。
                        </p>
                      )}
                      {(swarmCtx.selectedSwarm.availability === "offline" ||
                        swarmCtx.selectedSwarm.availability ===
                          "unauthorized" ||
                        swarmCtx.selectedSwarm.availability === "error") && (
                        <p className="footnote mono">
                          不可用原因：
                          {swarmCtx.selectedSwarm.errorCode ?? "PROBE_FAILED"}
                          {swarmCtx.selectedSwarm.errorMessage
                            ? ` — ${swarmCtx.selectedSwarm.errorMessage}`
                            : ""}
                        </p>
                      )}
                      <div className="row-actions sub-block">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!hasClient || swarmCtx.busy}
                          onClick={() => void swarmCtx.retrySelectedSwarm()}
                        >
                          {swarmCtx.busy ? "探测中…" : "探测连接 / 重试"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={onFocusSwarmSwitcher}
                        >
                          另选空间
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="sub-block">
                  <p className="muted">
                    {swarmCtx.selectionNotice ??
                      "当前未选择有效 Swarm，请在右上角切换器中选择空间。"}
                  </p>
                  <div className="row-actions">
                    {swarmCtx.selectionState === "catalog-error" ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!hasClient || swarmCtx.busy}
                        onClick={() => void swarmCtx.reloadCatalog()}
                      >
                        重试加载目录
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={onFocusSwarmSwitcher}
                      >
                        选择空间
                      </button>
                    )}
                  </div>
                </div>
              )}
            </article>

            <section className="panel-grid" aria-label="System Overview">
              <article className="panel">
                <header className="panel-head">
                  <h2>Runs &amp; Sessions</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span className={badgeTone(overview?.runs.completeness)}>
                      {overview?.runs.completeness ?? "unknown"}
                    </span>
                  </div>
                </header>
                {overview?.runs.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Active runs / sessions</dt>
                      <dd className="mono">
                        {overview.runs.value.activeCount}
                      </dd>
                    </div>
                    <div>
                      <dt>Registry sessions</dt>
                      <dd className="mono">
                        {overview.runs.value.sessionsCount}
                      </dd>
                    </div>
                    <div>
                      <dt>Recent history</dt>
                      <dd className="mono">
                        {overview.runs.value.historySampleCount}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.runs.error?.message ??
                      "No overview sampled yet."}
                  </p>
                )}
                <p className="footnote">
                  Coverage: current Daemon + Session Registry + local history
                  SQLite; external unmanaged OS processes are not enumerated.
                </p>
              </article>

              <article className="panel">
                <header className="panel-head">
                  <h2>Connections</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span
                      className={badgeTone(overview?.connections.completeness)}
                    >
                      {overview?.connections.stale ? "stale" : "observed"}
                    </span>
                  </div>
                </header>
                {overview?.connections.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Registered sources</dt>
                      <dd className="mono">
                        {overview.connections.value.total}
                      </dd>
                    </div>
                    <div>
                      <dt>Unhealthy</dt>
                      <dd className="mono">
                        {overview.connections.value.unhealthy}
                      </dd>
                    </div>
                    <div>
                      <dt>Stale</dt>
                      <dd className="mono">
                        {overview.connections.value.stale}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.connections.error?.message ??
                      "Connections unavailable."}
                  </p>
                )}
                <p className="footnote">
                  Passive views never connect to remote Hubs; use Swarms → Probe
                  Hubs for explicit read-only verification.
                </p>
              </article>

              <article className="panel">
                <header className="panel-head">
                  <h2>Storage &amp; Retention</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span className={badgeTone(overview?.storage.completeness)}>
                      {overview?.storage.completeness ?? "unknown"}
                    </span>
                  </div>
                </header>
                {overview?.storage.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Cached local blocks</dt>
                      <dd className="mono">
                        {formatBytes(overview.storage.value.cachedBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Pinned closure</dt>
                      <dd className="mono">
                        {formatBytes(overview.storage.value.pinnedBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Total protected</dt>
                      <dd className="mono">
                        {formatBytes(overview.storage.value.protectedBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Reclaimable</dt>
                      <dd className="mono">unknown (not estimated)</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.storage.error?.message ?? "Storage unavailable."}
                  </p>
                )}
              </article>

              <article className="panel">
                <header className="panel-head">
                  <h2>Write Conflicts &amp; Sync</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span
                      className={badgeTone(overview?.diagnostics.completeness)}
                    >
                      {overview?.diagnostics.completeness ?? "unknown"}
                    </span>
                  </div>
                </header>
                {overview?.diagnostics.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Retained events</dt>
                      <dd className="mono">
                        {overview.diagnostics.value.totalRetained}
                      </dd>
                    </div>
                    <div>
                      <dt>Recent PATH_CONFLICT</dt>
                      <dd className="mono">
                        {overview.diagnostics.value.recentConflicts}
                      </dd>
                    </div>
                    <div>
                      <dt>Coverage start</dt>
                      <dd className="mono">
                        {overview.diagnostics.value.coverageStart ?? "none yet"}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.diagnostics.error?.message ??
                      "Diagnostics unavailable."}
                  </p>
                )}
              </article>
            </section>
          </>
        )}

        {tab === "connections" && (
          <section className="panel" aria-label="Connections">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Swarm &amp; Hub Connections</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <span className="muted mono">
                Observed: {connections?.observedAt ?? "not yet probed"}
              </span>
            </header>
            <p className="scope-note">
              反映本机 Daemon 全局观测的全部已登记连接，不受当前所选 Swarm
              过滤。
            </p>
            {!connections ? (
              <p className="muted">Loading connections…</p>
            ) : connections.items.length === 0 ? (
              <p className="muted">No Swarm or Hub registrations found.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Source / Alias</th>
                      <th>Layers (Reach / Trust / Read / Write)</th>
                      <th>Last Known HEAD / Seq</th>
                      <th>Freshness / Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {connections.items.map((item) => {
                      const isSelected =
                        item.identityKey === swarmCtx.selectedIdentityKey;
                      return (
                        <tr
                          key={item.identityKey}
                          className={isSelected ? "row-selected" : undefined}
                        >
                          <td>
                            <div className="badge-row">
                              <strong>{item.alias ?? "(unnamed)"}</strong>
                              {isSelected && (
                                <span className="badge swarm-scope-badge">
                                  当前选中
                                </span>
                              )}
                            </div>
                            <div className="muted mono">
                              {item.transport}
                              {item.url ? ` · ${item.url}` : ""}
                            </div>
                          </td>
                          <td>
                            <div className="badge-row">
                              <span className={badgeTone(item.reachability)}>
                                reach:{item.reachability}
                              </span>
                              <span className={badgeTone(item.trust)}>
                                trust:{item.trust}
                              </span>
                              <span className={badgeTone(item.read)}>
                                read:{item.read}
                              </span>
                              <span className={badgeTone(item.write)}>
                                write:{item.write}
                              </span>
                            </div>
                          </td>
                          <td className="mono">
                            <div>seq={String(item.lastSeq ?? "—")}</div>
                            <div>{shortCid(item.lastHeadCid)}</div>
                          </td>
                          <td>
                            <span
                              className={
                                item.stale
                                  ? "badge badge-warn"
                                  : "badge badge-ok"
                              }
                            >
                              {item.stale ? "stale" : "fresh"}
                            </span>
                            {item.errorCode && (
                              <div className="muted mono">
                                {item.errorCode}: {item.errorMessage}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {tab === "storage" && (
          <section className="panel" aria-label="Storage and Retention">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Storage &amp; Retention Attribution</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <span className={badgeTone(storage?.completeness)}>
                {storage?.completeness ?? "loading"}
              </span>
            </header>
            <p className="scope-note">
              反映本机 Store 全局占用与保留归属，不受当前所选 Swarm 过滤。
            </p>
            {!storage ? (
              <p className="muted">Loading local retention observation…</p>
            ) : (
              <>
                <dl className="metric-grid">
                  <div>
                    <dt>Cached local blocks</dt>
                    <dd className="mono">
                      {formatBytes(storage.storage.cachedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Pinned closure</dt>
                    <dd className="mono">
                      {formatBytes(storage.storage.pinnedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Total protected union</dt>
                    <dd className="mono">
                      {formatBytes(storage.storage.protectedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Reclaimable</dt>
                    <dd className="mono">unknown (null)</dd>
                  </div>
                  <div>
                    <dt>Temp protection (intents / stages)</dt>
                    <dd className="mono">
                      {formatBytes(
                        storage.storage.tempProtection.uniqueLocalBytes,
                      )}{" "}
                      ({storage.storage.tempProtection.intentRoots} intents,{" "}
                      {storage.storage.tempProtection.stagedBlocks} stages)
                    </dd>
                  </div>
                  <div>
                    <dt>Host built-in CARs (separate)</dt>
                    <dd className="mono">
                      {storage.storage.hostBuiltin.count} apps (
                      {formatBytes(storage.storage.hostBuiltin.totalBlockBytes)}
                      )
                    </dd>
                  </div>
                </dl>
                <p className="footnote">{storage.storage.overlapNote}</p>
                <p className="footnote">{storage.storage.reclaimableNote}</p>
                {!storage.storage.complete && (
                  <div className="alert-banner" role="alert">
                    Partial observation ({storage.storage.incompleteReason}):
                    reported bytes are lower bounds, not complete totals.
                  </div>
                )}
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Owner</th>
                        <th>Category / Lifecycle</th>
                        <th>Roots (Rec / Dir)</th>
                        <th>Unique Local Bytes</th>
                        <th>Completeness</th>
                      </tr>
                    </thead>
                    <tbody>
                      {storage.storage.owners.map((owner) => (
                        <tr key={owner.ownerId}>
                          <td className="mono">{owner.ownerId}</td>
                          <td>
                            <span className="badge badge-muted">
                              {owner.category}
                            </span>{" "}
                            <span className="muted">{owner.lifecycle}</span>
                          </td>
                          <td className="mono">
                            {owner.recursiveRoots.length} /{" "}
                            {owner.directRoots.length}
                          </td>
                          <td className="mono">
                            {formatBytes(owner.uniqueLocalBytes)}
                          </td>
                          <td>
                            <span
                              className={
                                owner.complete
                                  ? "badge badge-ok"
                                  : "badge badge-warn"
                              }
                            >
                              {owner.complete
                                ? "complete"
                                : `missing (${owner.missingBlocks.length})`}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {tab === "diagnostics" && (
          <section className="panel" aria-label="Conflict Diagnostics">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Write Conflicts &amp; Sync Diagnostics</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <span className="muted mono">
                Coverage start: {diagnostics?.coverageStart ?? "none"} ·
                Retained: {diagnostics?.totalRetained ?? 0}
              </span>
            </header>
            <p className="scope-note">
              反映本机 Daemon 全局写入冲突与同步诊断，不受当前所选 Swarm 过滤。
            </p>
            {!diagnostics ? (
              <p className="muted">Loading diagnostics journal…</p>
            ) : diagnostics.items.length === 0 ? (
              <p className="muted">
                No write or conflict events recorded since coverage start.
              </p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Time / Source</th>
                      <th>Status / Operation</th>
                      <th>Path &amp; Expected / Actual CID</th>
                      <th>Seq / HEAD / Merge Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diagnostics.items.map((ev) => (
                      <tr key={ev.eventId}>
                        <td className="mono">
                          <div>{ev.observedAt}</div>
                          <div className="muted">
                            {ev.source} ·{" "}
                            {ev.swarm.alias ?? ev.swarm.url ?? "—"}
                          </div>
                        </td>
                        <td>
                          <span className={badgeTone(ev.status)}>
                            {ev.status}
                          </span>{" "}
                          <span className="mono">{ev.operation}</span>
                          {ev.code && (
                            <div className="muted mono">{ev.code}</div>
                          )}
                        </td>
                        <td className="mono">
                          <div>path: {ev.path ?? "—"}</div>
                          <div>
                            exp: {shortCid(ev.expectedCid)} · act:{" "}
                            {shortCid(ev.actualCid)}
                          </div>
                        </td>
                        <td className="mono">
                          <div>
                            seq={String(ev.seq ?? "—")} · {shortCid(ev.headCid)}
                          </div>
                          <div className="muted">
                            auto-merge: {ev.mergeEvidence}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
