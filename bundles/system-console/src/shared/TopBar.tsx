import { useRef, type KeyboardEvent, type RefObject } from "react";
import { Search } from "lucide-react";
import {
  isSystemSettingsSection,
  type NormalizedConsoleTab,
  type PrimaryWorkspace,
  type SystemSettingsSection,
} from "./model.js";
import type { SwarmSelectionContextValue } from "./swarm-context.js";
import { SwarmProfileMenu } from "./SwarmProfileMenu.js";

export interface TopBarProps {
  readonly title: string;
  readonly activeTab: NormalizedConsoleTab;
  readonly activeSessionsCount: number;
  readonly onSelectWorkspace: (workspace: PrimaryWorkspace) => void;
  readonly onOpenSystemSettings: (section?: SystemSettingsSection) => void;
  readonly onOpenSpotlight: () => void;
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly profileDisplayName: string | null;
  readonly swarmMenuTriggerRef?: RefObject<HTMLButtonElement | null>;
  readonly hasClient: boolean;
}

export function TopBar({
  title,
  activeTab,
  activeSessionsCount,
  onSelectWorkspace,
  onOpenSystemSettings,
  onOpenSpotlight,
  swarmCtx,
  profileDisplayName,
  swarmMenuTriggerRef,
  hasClient,
}: TopBarProps) {
  const validSwarm = swarmCtx.selectedSwarm;
  const searchDisabled = !validSwarm || swarmCtx.selectionState === "loading";
  const filesTabRef = useRef<HTMLButtonElement | null>(null);
  const runsTabRef = useRef<HTMLButtonElement | null>(null);

  const handleWorkspaceKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    current: PrimaryWorkspace,
  ) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next: PrimaryWorkspace = current === "files" ? "runs" : "files";
    onSelectWorkspace(next);
    if (next === "files") {
      filesTabRef.current?.focus();
    } else {
      runsTabRef.current?.focus();
    }
  };

  return (
    <header className="topbar-3col" aria-label="Console Top Bar">
      <div className="topbar-left">
        <button
          type="button"
          className="topbar-brand-btn"
          data-testid="topbar-brand"
          title={title}
          aria-label={`${title} — 返回文件工作区`}
          onClick={() => {
            onSelectWorkspace("files");
          }}
        >
          <span className="brand-mark" aria-hidden="true">
            IC
          </span>
          <span className="topbar-brand-title">IPAB Console</span>
        </button>

        <div
          className="topbar-workspace-segmented"
          role="tablist"
          aria-label="主工作区切换"
        >
          <button
            ref={filesTabRef}
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            className={
              activeTab === "files"
                ? "topbar-seg-btn topbar-seg-btn-active"
                : "topbar-seg-btn"
            }
            data-testid="workspace-tab-files"
            onClick={() => {
              onSelectWorkspace("files");
            }}
            onKeyDown={(event) => {
              handleWorkspaceKeyDown(event, "files");
            }}
          >
            文件
          </button>
          <button
            ref={runsTabRef}
            type="button"
            role="tab"
            aria-selected={activeTab === "runs"}
            className={
              activeTab === "runs"
                ? "topbar-seg-btn topbar-seg-btn-active"
                : "topbar-seg-btn"
            }
            data-testid="workspace-tab-runs"
            onClick={() => {
              onSelectWorkspace("runs");
            }}
            onKeyDown={(event) => {
              handleWorkspaceKeyDown(event, "runs");
            }}
          >
            <span>会话</span>
            {activeSessionsCount > 0 && (
              <span
                className="topbar-count-badge"
                data-testid="workspace-runs-badge"
              >
                {activeSessionsCount}
              </span>
            )}
          </button>
        </div>
      </div>

      <div className="topbar-center">
        <button
          type="button"
          className="topbar-search-trigger"
          data-testid="spotlight-trigger"
          disabled={searchDisabled}
          title={
            validSwarm
              ? `在 ${validSwarm.displayName} 中搜索（⌘K / Ctrl+K）`
              : "请先选择有效空间后搜索"
          }
          onClick={onOpenSpotlight}
        >
          <Search size={14} aria-hidden="true" className="topbar-search-icon" />
          <span className="topbar-search-placeholder">
            {validSwarm
              ? `在 ${validSwarm.displayName} 中搜索…`
              : "请先选择空间后搜索"}
          </span>
          <kbd className="topbar-kbd">⌘K</kbd>
        </button>
      </div>

      <div className="topbar-right">
        <SwarmProfileMenu
          swarmCtx={swarmCtx}
          profileDisplayName={profileDisplayName}
          inSystemSettings={isSystemSettingsSection(activeTab)}
          onOpenSystemSettings={onOpenSystemSettings}
          {...(swarmMenuTriggerRef ? { triggerRef: swarmMenuTriggerRef } : {})}
          hasClient={hasClient}
        />
      </div>
    </header>
  );
}
