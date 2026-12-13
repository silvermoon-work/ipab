import type { RefObject } from "react";
import { Search } from "lucide-react";
import type { ConsoleTab, GlobalConsoleTab } from "./model.js";
import type { SwarmSelectionContextValue } from "./swarm-context.js";
import { SwarmProfileMenu } from "./SwarmProfileMenu.js";

export interface TopBarProps {
  readonly title: string;
  readonly activeTab: ConsoleTab;
  readonly onSelectPrimaryTab: (tab: "files" | "runs") => void;
  readonly onSelectGlobalView: (tab: GlobalConsoleTab) => void;
  readonly onOpenSpotlight: () => void;
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly profileDisplayName: string | null;
  readonly swarmMenuTriggerRef?: RefObject<HTMLButtonElement | null>;
  readonly hasClient: boolean;
}

export function TopBar({
  title,
  activeTab,
  onSelectPrimaryTab,
  onSelectGlobalView,
  onOpenSpotlight,
  swarmCtx,
  profileDisplayName,
  swarmMenuTriggerRef,
  hasClient,
}: TopBarProps) {
  const validSwarm = swarmCtx.selectedSwarm;
  const searchDisabled = !validSwarm || swarmCtx.selectionState === "loading";

  return (
    <header className="topbar-3col" aria-label="Console Top Bar">
      <div className="topbar-left">
        <div className="topbar-brand">
          <span className="brand-mark" aria-hidden="true">
            IC
          </span>
          <span className="topbar-brand-title">{title}</span>
        </div>
        <nav className="topbar-nav" aria-label="主导航">
          <button
            type="button"
            className={
              activeTab === "files"
                ? "topbar-nav-btn topbar-nav-btn-active"
                : "topbar-nav-btn"
            }
            aria-current={activeTab === "files" ? "page" : undefined}
            onClick={() => {
              onSelectPrimaryTab("files");
            }}
          >
            Files
          </button>
          <button
            type="button"
            className={
              activeTab === "runs"
                ? "topbar-nav-btn topbar-nav-btn-active"
                : "topbar-nav-btn"
            }
            aria-current={activeTab === "runs" ? "page" : undefined}
            onClick={() => {
              onSelectPrimaryTab("runs");
            }}
          >
            Sessions
          </button>
        </nav>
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
              : "请先选择有效 Swarm 后搜索"
          }
          onClick={onOpenSpotlight}
        >
          <Search size={14} aria-hidden="true" className="topbar-search-icon" />
          <span className="topbar-search-placeholder">
            {validSwarm
              ? `在 ${validSwarm.displayName} 中搜索…`
              : "请先选择 Swarm 后搜索"}
          </span>
          <kbd className="topbar-kbd">⌘K</kbd>
        </button>
      </div>

      <div className="topbar-right">
        <SwarmProfileMenu
          swarmCtx={swarmCtx}
          profileDisplayName={profileDisplayName}
          activeTab={activeTab}
          onSelectGlobalView={onSelectGlobalView}
          {...(swarmMenuTriggerRef ? { triggerRef: swarmMenuTriggerRef } : {})}
          hasClient={hasClient}
        />
      </div>
    </header>
  );
}
