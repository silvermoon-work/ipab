import { useMemo, useRef, useState, type RefObject } from "react";
import { DropdownMenu } from "radix-ui";
import { Check, ChevronDown, RefreshCw } from "lucide-react";
import type {
  ConsoleTab,
  GlobalConsoleTab,
  SwarmAvailability,
  SwarmCatalogEntry,
} from "./model.js";
import type { SwarmSelectionContextValue } from "./swarm-context.js";

export function availabilityLabel(
  availability: SwarmAvailability,
  transport: SwarmCatalogEntry["transport"],
): string | null {
  if (availability === "available") {
    return transport === "local" ? "本机可用" : "已连接";
  }
  if (availability === "stale") return null;
  if (availability === "unobserved") return "尚未观测";
  if (availability === "offline") return "离线";
  if (availability === "unauthorized") return "无权限";
  if (availability === "unsupported") return "暂不支持";
  return "探测异常";
}

export function availabilityTone(availability: SwarmAvailability): string {
  if (availability === "available" || availability === "stale") {
    return "badge badge-ok";
  }
  if (availability === "unsupported") {
    return "badge badge-warn";
  }
  if (
    availability === "offline" ||
    availability === "unauthorized" ||
    availability === "error"
  ) {
    return "badge badge-danger";
  }
  return "badge badge-muted";
}

export function formatSwarmOptionLabel(
  entry: SwarmCatalogEntry,
  duplicateNames: ReadonlySet<string>,
): string {
  if (entry.transport === "local") {
    return "local（本机空间）";
  }
  if (!entry.alias) {
    return `(未命名) · ${entry.transport} · ${entry.disambiguator}`;
  }
  if (duplicateNames.has(entry.displayName)) {
    return `${entry.displayName} · ${entry.transport} · ${entry.disambiguator}`;
  }
  return `${entry.displayName} · ${entry.transport}`;
}

export const GLOBAL_VIEW_ITEMS: readonly {
  readonly id: GlobalConsoleTab;
  readonly label: string;
  readonly subtitle: string;
}[] = [
  { id: "runs", label: "Sessions", subtitle: "运行与会话" },
  { id: "overview", label: "Overview", subtitle: "系统总览" },
  { id: "connections", label: "Swarms", subtitle: "原 Connections" },
  { id: "storage", label: "Storage", subtitle: "本地存储与保留" },
  { id: "diagnostics", label: "Diagnostics", subtitle: "冲突与同步诊断" },
];

export interface SwarmProfileMenuProps {
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly profileDisplayName: string | null;
  readonly activeTab: ConsoleTab;
  readonly onSelectGlobalView: (tab: GlobalConsoleTab) => void;
  readonly triggerRef?: RefObject<HTMLButtonElement | null>;
  readonly hasClient: boolean;
}

function statusDotClass(
  selectionState: SwarmSelectionContextValue["selectionState"],
  availability: SwarmAvailability | undefined,
): string {
  if (selectionState === "loading") return "status-dot status-dot-muted";
  if (!availability) return "status-dot status-dot-warn";
  if (availability === "available" || availability === "stale") {
    return "status-dot status-dot-ok";
  }
  if (availability === "unsupported") {
    return "status-dot status-dot-warn";
  }
  if (
    availability === "offline" ||
    availability === "unauthorized" ||
    availability === "error"
  ) {
    return "status-dot status-dot-danger";
  }
  return "status-dot status-dot-muted";
}

export function SwarmProfileMenu({
  swarmCtx,
  profileDisplayName,
  activeTab,
  onSelectGlobalView,
  triggerRef,
  hasClient,
}: SwarmProfileMenuProps) {
  const [open, setOpen] = useState(false);
  const pointerDownHandledRef = useRef(false);

  const duplicateDisplayNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of swarmCtx.catalog) {
      counts.set(item.displayName, (counts.get(item.displayName) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) dups.add(name);
    }
    return dups;
  }, [swarmCtx.catalog]);

  const swarmLabel = swarmCtx.selectedSwarm
    ? swarmCtx.selectedSwarm.displayName
    : swarmCtx.selectionState === "loading"
      ? "加载中…"
      : "未选择空间";

  const collapsedProfileLabel =
    profileDisplayName && profileDisplayName.trim().length > 0
      ? profileDisplayName.trim()
      : "Profile";

  const expandedProfileLabel =
    profileDisplayName && profileDisplayName.trim().length > 0
      ? profileDisplayName.trim()
      : "Profile（未配置名称）";

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <button
          ref={triggerRef}
          type="button"
          className="profile-menu-trigger"
          data-testid="swarm-profile-trigger"
          aria-label="Swarm 与 Profile 菜单"
          onPointerDown={() => {
            pointerDownHandledRef.current = true;
          }}
          onClick={() => {
            if (pointerDownHandledRef.current) {
              pointerDownHandledRef.current = false;
              return;
            }
            // Fallback for programmatic / jsdom .click() where pointerdown is not dispatched
            setOpen((prev) => !prev);
          }}
        >
          <span
            className={statusDotClass(
              swarmCtx.selectionState,
              swarmCtx.selectedSwarm?.availability,
            )}
            aria-hidden="true"
          />
          <span className="profile-menu-swarm">{swarmLabel}</span>
          <span className="profile-menu-sep" aria-hidden="true">
            ·
          </span>
          <span className="profile-menu-name">{collapsedProfileLabel}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="profile-menu-content"
          align="end"
          sideOffset={6}
          data-testid="swarm-profile-menu"
        >
          <div className="profile-menu-identity">
            <span className="profile-menu-section-title">当前 Profile</span>
            <strong className="profile-menu-identity-value">
              {expandedProfileLabel}
            </strong>
          </div>

          <DropdownMenu.Separator className="profile-menu-separator" />

          <DropdownMenu.Label className="profile-menu-label">
            切换 Swarm（仅当前视口）
          </DropdownMenu.Label>

          {swarmCtx.catalog.length === 0 ? (
            <div className="profile-menu-empty muted">
              {swarmCtx.selectionState === "catalog-error"
                ? "Swarm 目录加载失败"
                : "暂无已登记 Swarm"}
            </div>
          ) : (
            swarmCtx.catalog.map((entry) => {
              const selected =
                entry.identityKey === swarmCtx.selectedIdentityKey;
              const badgeText = availabilityLabel(
                entry.availability,
                entry.transport,
              );
              return (
                <DropdownMenu.Item
                  key={entry.identityKey}
                  className={
                    selected
                      ? "profile-menu-item profile-menu-item-active"
                      : "profile-menu-item"
                  }
                  data-swarm-key={entry.identityKey}
                  onSelect={() => {
                    void swarmCtx.selectSwarm(entry.identityKey);
                  }}
                >
                  <span className="profile-menu-item-main">
                    <span
                      className="profile-menu-item-check"
                      aria-hidden="true"
                    >
                      {selected ? <Check size={13} /> : null}
                    </span>
                    <span className="profile-menu-item-label">
                      {formatSwarmOptionLabel(entry, duplicateDisplayNames)}
                    </span>
                  </span>
                  {badgeText && (
                    <span className={availabilityTone(entry.availability)}>
                      {badgeText}
                    </span>
                  )}
                </DropdownMenu.Item>
              );
            })
          )}

          {hasClient && (
            <DropdownMenu.Item
              className="profile-menu-item profile-menu-action"
              disabled={swarmCtx.busy}
              onSelect={() => {
                if (swarmCtx.selectionState === "catalog-error") {
                  void swarmCtx.reloadCatalog();
                } else if (swarmCtx.selectedSwarm?.transport === "hub") {
                  void swarmCtx.retrySelectedSwarm();
                } else {
                  void swarmCtx.reloadCatalog();
                }
              }}
            >
              <span className="profile-menu-item-main">
                <RefreshCw size={13} aria-hidden="true" />
                <span>
                  {swarmCtx.selectionState === "catalog-error"
                    ? "重试加载目录"
                    : swarmCtx.selectedSwarm?.transport === "hub"
                      ? "探测连接 / 重试"
                      : "刷新 Swarm 目录"}
                </span>
              </span>
            </DropdownMenu.Item>
          )}

          <DropdownMenu.Separator className="profile-menu-separator" />

          <DropdownMenu.Label className="profile-menu-label">
            本机全局视图
          </DropdownMenu.Label>

          {GLOBAL_VIEW_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <DropdownMenu.Item
                key={item.id}
                className={
                  active
                    ? "profile-menu-item profile-menu-item-active"
                    : "profile-menu-item"
                }
                data-global-view={item.id}
                onSelect={() => {
                  onSelectGlobalView(item.id);
                }}
              >
                <span className="profile-menu-item-main">
                  <span className="profile-menu-item-check" aria-hidden="true">
                    {active ? <Check size={13} /> : null}
                  </span>
                  <span>{item.label}</span>
                </span>
                <span className="profile-menu-sub">{item.subtitle}</span>
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
