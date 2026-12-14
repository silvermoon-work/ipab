import { useRef, type KeyboardEvent } from "react";
import { Activity, HardDrive, Network, User } from "lucide-react";
import {
  formatBytes,
  type ConnectionsResponse,
  type DiagnosticsResponse,
  type OverviewResponse,
  type PrimaryWorkspace,
  type ProfileLoadState,
  type StorageResponse,
  type SystemSettingsSection,
} from "./model.js";
import type { SwarmSelectionContextValue } from "./swarm-context.js";
import {
  ConnectionsSection,
  DiagnosticsSection,
  ProfileSection,
  StorageSection,
} from "./SystemSettingsSections.js";

const SETTINGS_NAV_ITEMS: readonly {
  readonly id: SystemSettingsSection;
  readonly label: string;
}[] = [
  { id: "connections", label: "空间与连接" },
  { id: "storage", label: "本地存储" },
  { id: "diagnostics", label: "同步与诊断" },
  { id: "profile", label: "资料与配置" },
];

function navIcon(section: SystemSettingsSection) {
  if (section === "connections") {
    return (
      <Network size={15} aria-hidden="true" className="settings-nav-icon" />
    );
  }
  if (section === "storage") {
    return (
      <HardDrive size={15} aria-hidden="true" className="settings-nav-icon" />
    );
  }
  if (section === "diagnostics") {
    return (
      <Activity size={15} aria-hidden="true" className="settings-nav-icon" />
    );
  }
  return <User size={15} aria-hidden="true" className="settings-nav-icon" />;
}

export interface GlobalSystemViewProps {
  readonly section: SystemSettingsSection;
  readonly lastWorkspace: PrimaryWorkspace;
  readonly onSelectSection: (section: SystemSettingsSection) => void;
  readonly onBackToWorkspace: () => void;
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly overview: OverviewResponse | null;
  readonly connections: ConnectionsResponse | null;
  readonly storage: StorageResponse | null;
  readonly diagnostics: DiagnosticsResponse | null;
  readonly profileState: ProfileLoadState;
  readonly sampledLabel: string;
  readonly staleNotice: boolean;
  readonly busy: boolean;
  readonly hasClient: boolean;
  readonly onManualRefresh: () => void;
  readonly onProbeAllConnections: () => void;
  readonly onProbeConnection: (identityKey: string) => void;
  readonly onRetryProfile: () => void;
}

export function GlobalSystemView({
  section,
  lastWorkspace,
  onSelectSection,
  onBackToWorkspace,
  swarmCtx,
  overview,
  connections,
  storage,
  diagnostics,
  profileState,
  sampledLabel,
  staleNotice,
  busy,
  hasClient,
  onManualRefresh,
  onProbeAllConnections,
  onProbeConnection,
  onRetryProfile,
}: GlobalSystemViewProps) {
  const navRefs = useRef<
    Partial<Record<SystemSettingsSection, HTMLButtonElement | null>>
  >({});

  const connectionsTotal =
    connections?.items.length ?? overview?.connections.value?.total ?? null;
  const connectionsUnhealthy = connections
    ? connections.items.filter(
        (item) =>
          item.transport === "hub" &&
          (item.reachability === "offline" ||
            item.reachability === "error" ||
            item.read === "denied" ||
            item.trust === "denied"),
      ).length
    : (overview?.connections.value?.unhealthy ?? 0);

  const storageCachedBytes =
    storage?.storage.cachedBytes ??
    overview?.storage.value?.cachedBytes ??
    null;

  const conflictCount = diagnostics
    ? diagnostics.items.filter((item) => item.status === "conflict").length
    : (overview?.diagnostics.value?.recentConflicts ?? 0);

  const handleNavKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIdx: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIdx = (index + 1) % SETTINGS_NAV_ITEMS.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIdx =
        (index - 1 + SETTINGS_NAV_ITEMS.length) % SETTINGS_NAV_ITEMS.length;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const target = SETTINGS_NAV_ITEMS[nextIdx]!;
    onSelectSection(target.id);
    navRefs.current[target.id]?.focus();
  };

  const summaryBadgeFor = (
    id: SystemSettingsSection,
  ): { readonly text: string; readonly tone: string } | null => {
    if (id === "connections" && connectionsTotal !== null) {
      return {
        text: String(connectionsTotal),
        tone:
          connectionsUnhealthy > 0
            ? "settings-nav-badge settings-nav-badge-warn"
            : "settings-nav-badge",
      };
    }
    if (id === "storage" && storageCachedBytes !== null) {
      return {
        text: formatBytes(storageCachedBytes),
        tone: "settings-nav-badge",
      };
    }
    if (id === "diagnostics" && conflictCount > 0) {
      return {
        text: String(conflictCount),
        tone: "settings-nav-badge settings-nav-badge-danger",
      };
    }
    return null;
  };

  return (
    <div
      className="settings-shell"
      data-testid="global-system-view"
      aria-label="系统管理"
    >
      <aside className="settings-sidebar" aria-label="系统管理侧栏">
        <button
          type="button"
          className="settings-back-btn"
          data-testid="system-settings-back"
          aria-label={
            lastWorkspace === "runs" ? "返回会话工作区" : "返回文件工作区"
          }
          onClick={onBackToWorkspace}
        >
          ← 返回工作区
        </button>

        <div
          className="settings-nav"
          role="tablist"
          aria-orientation="vertical"
          aria-label="系统管理导航"
        >
          {SETTINGS_NAV_ITEMS.map((item, idx) => {
            const active = section === item.id;
            const summary = summaryBadgeFor(item.id);
            return (
              <button
                key={item.id}
                ref={(el) => {
                  navRefs.current[item.id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`system-nav-${item.id}`}
                className={
                  active
                    ? "settings-nav-item settings-nav-item-active"
                    : "settings-nav-item"
                }
                onClick={() => {
                  onSelectSection(item.id);
                }}
                onKeyDown={(event) => {
                  handleNavKeyDown(event, idx);
                }}
              >
                <span className="settings-nav-main">
                  {navIcon(item.id)}
                  <span className="settings-nav-label">{item.label}</span>
                </span>
                {summary && (
                  <span className={summary.tone}>{summary.text}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="settings-sidebar-foot">
          <div className="settings-sidebar-scope">本机全局设置</div>
          <div className="mono meta-time">采样：{sampledLabel}</div>
          {staleNotice && (
            <span className="badge badge-warn">显示上次观测结果</span>
          )}
        </div>
      </aside>

      <div className="settings-content">
        {section === "connections" && (
          <ConnectionsSection
            connections={connections}
            swarmCtx={swarmCtx}
            busy={busy}
            hasClient={hasClient}
            onProbeAllConnections={onProbeAllConnections}
            onProbeConnection={onProbeConnection}
          />
        )}

        {section === "storage" && (
          <StorageSection
            storage={storage}
            busy={busy}
            hasClient={hasClient}
            onRefresh={onManualRefresh}
          />
        )}

        {section === "diagnostics" && (
          <DiagnosticsSection
            diagnostics={diagnostics}
            busy={busy}
            hasClient={hasClient}
            onRefresh={onManualRefresh}
          />
        )}

        {section === "profile" && (
          <ProfileSection
            profileState={profileState}
            hasClient={hasClient}
            onRetryProfile={onRetryProfile}
          />
        )}
      </div>
    </div>
  );
}
