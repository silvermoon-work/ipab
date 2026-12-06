import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  Inbox,
  KeyRound,
  Keyboard,
  LayoutDashboard,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Users,
} from "lucide-react";
import type { HubOwnerUiSnapshot } from "../hub-ui-html.js";
import {
  cn,
  fetchHubSnapshot,
  fmtShortTime,
  fmtTime,
  readBootstrapConfig,
  readCsrfToken,
  shortKey,
  type ViewId,
} from "./api.js";
import {
  ConfirmDialog,
  type ConfirmDialogRequest,
} from "./components/ConfirmDialog.js";
import { ShortcutsDialog } from "./components/ShortcutsDialog.js";
import {
  ToastStack,
  type ToastItem,
  type ToastTone,
} from "./components/ToastStack.js";
import {
  Badge,
  Button,
  MonoValue,
  Separator,
  Tooltip,
  TooltipProvider,
} from "./components/ui/primitives.js";
import { AuthorityView } from "./views/AuthorityView.js";
import { MembersView } from "./views/MembersView.js";
import { OverviewView } from "./views/OverviewView.js";
import { RequestsView } from "./views/RequestsView.js";

type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "ipab-hub-ui-theme";

function detectInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage restriction
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

interface NavDef {
  id: ViewId;
  label: string;
  shortcut: string;
  icon: ReactNode;
}

const NAV_ITEMS: readonly NavDef[] = [
  {
    id: "overview",
    label: "Overview",
    shortcut: "1",
    icon: <LayoutDashboard className="h-4 w-4" />,
  },
  {
    id: "requests",
    label: "Join Requests",
    shortcut: "2",
    icon: <Inbox className="h-4 w-4" />,
  },
  {
    id: "members",
    label: "Members",
    shortcut: "3",
    icon: <Users className="h-4 w-4" />,
  },
  {
    id: "authority",
    label: "Hub Authority",
    shortcut: "4",
    icon: <KeyRound className="h-4 w-4" />,
  },
];

export function App() {
  const csrfToken = useMemo(() => readCsrfToken(), []);
  const bootstrap = useMemo(() => readBootstrapConfig(), []);

  const [theme, setTheme] = useState<ThemeMode>(detectInitialTheme);
  const [activeView, setActiveView] = useState<ViewId>("overview");
  const [snapshot, setSnapshot] = useState<HubOwnerUiSnapshot | null>(null);
  const [pendingSnapshot, setPendingSnapshot] =
    useState<HubOwnerUiSnapshot | null>(null);
  const [bffError, setBffError] = useState<string | null>(null);
  const [polling, setPolling] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [requestFilter, setRequestFilter] = useState("");
  const [memberFilter, setMemberFilter] = useState("");
  const [confirmReq, setConfirmReq] = useState<ConfirmDialogRequest | null>(
    null,
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const mainRef = useRef<HTMLElement | null>(null);
  const snapshotRef = useRef<HubOwnerUiSnapshot | null>(null);
  const fetchInFlightRef = useRef(false);
  const queuedForceRefreshRef = useRef(false);
  const confirmOpenRef = useRef(false);
  const shortcutsOpenRef = useRef(false);
  const toastIdRef = useRef(1);

  snapshotRef.current = snapshot;
  confirmOpenRef.current = confirmReq !== null;
  shortcutsOpenRef.current = shortcutsOpen;

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage restriction
    }
  }, [theme]);

  const showToast = useCallback((message: string, tone: ToastTone = "info") => {
    const id = toastIdRef.current++;
    setToasts((prev) => [...prev.slice(-4), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const handleCopied = useCallback(
    (label: string, ok: boolean) => {
      if (ok) {
        showToast(`Copied ${label} to clipboard.`, "ok");
      } else {
        showToast("Clipboard unavailable; select and copy manually.", "err");
      }
    },
    [showToast],
  );

  const isAnyOverlayOpen = useCallback(() => {
    return (
      confirmOpenRef.current ||
      shortcutsOpenRef.current ||
      document.querySelector(
        '[role="dialog"][data-state="open"], [role="listbox"][data-state="open"]',
      ) !== null
    );
  }, []);

  const isUserInteracting = useCallback(() => {
    if (isAnyOverlayOpen()) return true;
    const active = document.activeElement;
    if (!active || !mainRef.current?.contains(active)) return false;
    const tag = active.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }, [isAnyOverlayOpen]);

  const flushPendingIfIdle = useCallback(() => {
    if (isUserInteracting()) return;
    setPendingSnapshot((pending) => {
      if (pending) {
        setSnapshot(pending);
      }
      return null;
    });
  }, [isUserInteracting]);

  const handleChildOverlayOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        window.setTimeout(() => {
          flushPendingIfIdle();
        }, 0);
      }
    },
    [flushPendingIfIdle],
  );

  const loadSnapshot = useCallback(
    async (forceApply = false) => {
      if (fetchInFlightRef.current) {
        if (forceApply) queuedForceRefreshRef.current = true;
        return;
      }
      fetchInFlightRef.current = true;
      setRefreshing(true);
      try {
        const next = await fetchHubSnapshot();
        setBffError(null);
        if (
          !forceApply &&
          snapshotRef.current !== null &&
          isUserInteracting()
        ) {
          setPendingSnapshot(next);
        } else {
          setSnapshot(next);
          setPendingSnapshot(null);
        }
      } catch (cause) {
        const msg = cause instanceof Error ? cause.message : String(cause);
        setBffError(msg);
        if (snapshotRef.current !== null) {
          showToast(`Refresh failed: ${msg}`, "err");
        }
      } finally {
        fetchInFlightRef.current = false;
        setRefreshing(false);
        if (queuedForceRefreshRef.current) {
          queuedForceRefreshRef.current = false;
          void loadSnapshot(true);
        }
      }
    },
    [isUserInteracting, showToast],
  );

  useEffect(() => {
    void loadSnapshot(true);
  }, [loadSnapshot]);

  useEffect(() => {
    window.setTimeout(() => {
      flushPendingIfIdle();
    }, 0);
  }, [activeView, flushPendingIfIdle]);

  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => {
      void loadSnapshot(false);
    }, 5000);
    return () => {
      window.clearInterval(timer);
    };
  }, [polling, loadSnapshot]);

  // Flush deferred background updates when user leaves an input inside main.
  useEffect(() => {
    const onFocusOut = () => {
      window.setTimeout(() => {
        flushPendingIfIdle();
      }, 0);
    };
    const mainEl = mainRef.current;
    mainEl?.addEventListener("focusout", onFocusOut);
    return () => {
      mainEl?.removeEventListener("focusout", onFocusOut);
    };
  }, [flushPendingIfIdle]);

  // Keyboard shortcuts (guarded behind open Radix dialogs/selects & inputs).
  useEffect(() => {
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.metaKey || evt.ctrlKey || evt.altKey) return;
      if (isAnyOverlayOpen()) return;
      if (evt.key === "Escape") {
        if (requestFilter || memberFilter) {
          setRequestFilter("");
          setMemberFilter("");
        }
        return;
      }
      const target = evt.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (evt.key === "1") setActiveView("overview");
      else if (evt.key === "2") setActiveView("requests");
      else if (evt.key === "3") setActiveView("members");
      else if (evt.key === "4") setActiveView("authority");
      else if (evt.key === "r") void loadSnapshot(true);
      else if (evt.key === "p") setPolling((p) => !p);
      else if (evt.key === "/") {
        const searchEl = document.getElementById("view-search");
        if (searchEl instanceof HTMLInputElement) {
          evt.preventDefault();
          searchEl.focus();
        }
      } else if (evt.key === "?") {
        setShortcutsOpen(true);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isAnyOverlayOpen, loadSnapshot, memberFilter, requestFilter]);

  const effectiveMode = snapshot?.mode ?? bootstrap.mode;
  const effectiveWritable = snapshot?.session.writable ?? bootstrap.writable;
  const swarmTitle =
    snapshot?.info?.name ??
    snapshot?.target.alias ??
    snapshot?.target.hubUrl ??
    "Connecting…";

  const renderNavBadge = (id: ViewId): ReactNode => {
    if (!snapshot) return null;
    if (id === "requests") {
      if (!snapshot.requests.available) {
        return (
          <Badge tone="muted" size="xs">
            —
          </Badge>
        );
      }
      const pct = snapshot.requests.maxPendingRequests
        ? snapshot.requests.pendingCount / snapshot.requests.maxPendingRequests
        : 0;
      const tone =
        pct >= 0.9
          ? "danger"
          : pct >= 0.75
            ? "warning"
            : snapshot.requests.pendingCount > 0
              ? "info"
              : "muted";
      return (
        <Badge tone={tone} size="xs">
          {snapshot.requests.pendingCount}
        </Badge>
      );
    }
    if (id === "members") {
      return (
        <Badge tone="muted" size="xs">
          {snapshot.members.available ? snapshot.members.totalCount : "—"}
        </Badge>
      );
    }
    if (id === "authority") {
      const authorityVerified =
        snapshot.trust.authoritySignatureValid &&
        snapshot.trust.errorCode !== "INVALID_AUTHORITY_EPOCH";
      return (
        <Badge
          tone={
            authorityVerified && snapshot.trust.hubKeyAuthorized
              ? "muted"
              : "danger"
          }
          size="xs"
        >
          {snapshot.authority
            ? String(snapshot.authority.authorizedHubKeys.length)
            : "—"}
        </Badge>
      );
    }
    return null;
  };

  const trustTooltipContent = snapshot ? (
    <div className="space-y-1 text-left">
      <div className="font-semibold">
        {snapshot.trust.verified
          ? "2-hop Hub Trust Chain Verified"
          : "Hub Trust Verification Failed"}
      </div>
      {snapshot.info ? (
        <>
          <div className="font-mono text-[11px] text-slate-300">
            Hub Key: {shortKey(snapshot.info.hubPublicKey, 12, 8)}
          </div>
          <div className="text-[11px] text-slate-300">
            Signed: {fmtTime(snapshot.info.signedAt)}
          </div>
        </>
      ) : null}
      {snapshot.trust.reason ? (
        <div className="text-[11px] text-rose-300">{snapshot.trust.reason}</div>
      ) : null}
    </div>
  ) : (
    "Verifying Hub 2-hop trust chain…"
  );

  return (
    <TooltipProvider>
      <div className="flex h-full min-h-screen flex-col bg-[var(--ui-bg)] text-[var(--ui-text)]">
        {/* Single-row responsive Top Bar */}
        <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-200/90 bg-white/95 px-4 backdrop-blur-xs dark:border-slate-800 dark:bg-slate-900/95 lg:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex shrink-0 items-center gap-2">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white shadow-xs">
                <ShieldCheck className="h-4 w-4" />
              </span>
              <h1 className="m-0 text-sm font-semibold tracking-tight whitespace-nowrap text-slate-900 dark:text-slate-50">
                IPAB Hub Owner
              </h1>
            </div>

            <Separator orientation="vertical" className="hidden sm:block" />

            <span
              title={swarmTitle}
              className="hidden max-w-[160px] truncate text-sm font-medium text-slate-700 sm:inline-block xl:max-w-[240px] dark:text-slate-200"
            >
              {swarmTitle}
            </span>

            <Tooltip content={trustTooltipContent}>
              <span className="inline-flex shrink-0">
                {bffError ? (
                  <Badge tone="danger">
                    <ShieldAlert className="h-3 w-3" />
                    <span>BFF Unreachable</span>
                  </Badge>
                ) : !snapshot ? (
                  <Badge tone="info">Verifying…</Badge>
                ) : snapshot.upstreamError ? (
                  <Badge tone="danger">
                    <ShieldAlert className="h-3 w-3" />
                    <span>{snapshot.upstreamError.code}</span>
                  </Badge>
                ) : snapshot.trust.verified ? (
                  <Badge tone="success">
                    <ShieldCheck className="h-3 w-3" />
                    <span>Verified</span>
                  </Badge>
                ) : (
                  <Badge tone="danger">
                    <ShieldAlert className="h-3 w-3" />
                    <span>Trust Failed</span>
                  </Badge>
                )}
              </span>
            </Tooltip>

            <Badge
              tone={effectiveWritable ? "default" : "warning"}
              className="hidden md:inline-flex"
            >
              {effectiveWritable ? "Writable" : "Read-only"}
            </Badge>

            <Badge tone="muted" className="hidden xl:inline-flex">
              {effectiveMode === "same-host-local"
                ? "Local Hub"
                : "Remote Proxy"}
            </Badge>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {pendingSnapshot ? (
              <Button
                variant="primary"
                size="xs"
                onClick={() => {
                  setSnapshot(pendingSnapshot);
                  setPendingSnapshot(null);
                }}
              >
                Apply update
              </Button>
            ) : null}

            {snapshot ? (
              <span
                title={`Last updated ${fmtTime(snapshot.fetchedAt)}`}
                className="mr-1 hidden font-mono text-xs tabular-nums text-slate-400 lg:inline-block dark:text-slate-500"
              >
                {fmtShortTime(snapshot.fetchedAt)}
              </span>
            ) : null}

            <Tooltip
              content={
                polling
                  ? "Pause 5s auto-polling (p)"
                  : "Resume 5s auto-polling (p)"
              }
            >
              <Button
                variant="outline"
                size="icon"
                aria-label={
                  polling ? "Pause auto-polling" : "Resume auto-polling"
                }
                onClick={() => {
                  setPolling((prev) => !prev);
                }}
              >
                {polling ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                )}
              </Button>
            </Tooltip>

            <Tooltip content="Refresh now (r)">
              <Button
                variant="outline"
                size="icon"
                aria-label="Refresh snapshot"
                onClick={() => {
                  void loadSnapshot(true);
                }}
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", refreshing && "animate-spin")}
                />
              </Button>
            </Tooltip>

            <Tooltip
              content={
                theme === "dark"
                  ? "Switch to light mode"
                  : "Switch to dark mode"
              }
            >
              <Button
                variant="outline"
                size="icon"
                aria-label={
                  theme === "dark"
                    ? "Switch to light mode"
                    : "Switch to dark mode"
                }
                onClick={() => {
                  setTheme((prev) => (prev === "dark" ? "light" : "dark"));
                }}
              >
                {theme === "dark" ? (
                  <Sun className="h-3.5 w-3.5 text-amber-400" />
                ) : (
                  <Moon className="h-3.5 w-3.5" />
                )}
              </Button>
            </Tooltip>

            <Tooltip content="Keyboard shortcuts (?)">
              <Button
                variant="outline"
                size="icon"
                aria-label="Keyboard shortcuts"
                onClick={() => {
                  setShortcutsOpen(true);
                }}
              >
                <Keyboard className="h-3.5 w-3.5" />
              </Button>
            </Tooltip>
          </div>
        </header>

        {/* App Shell */}
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Sidebar */}
          <aside className="flex w-full shrink-0 flex-col border-b border-slate-200/90 bg-white dark:border-slate-800 dark:bg-slate-900/70 md:w-64 md:border-b-0 md:border-r">
            <nav
              aria-label="Hub owner navigation"
              className="flex flex-col gap-1 p-3"
            >
              <div className="px-2.5 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Console
              </div>
              {NAV_ITEMS.map((item) => {
                const isActive = activeView === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => {
                      setActiveView(item.id);
                    }}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40",
                      isActive
                        ? "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300"
                        : "text-slate-600 hover:bg-slate-100/80 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/70 dark:hover:text-slate-100",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={cn(
                          "shrink-0",
                          isActive
                            ? "text-blue-600 dark:text-blue-400"
                            : "text-slate-400 dark:text-slate-500",
                        )}
                      >
                        {item.icon}
                      </span>
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {renderNavBadge(item.id)}
                    </span>
                  </button>
                );
              })}
            </nav>

            {/* Bottom Connection Card */}
            {snapshot ? (
              <div className="mt-auto p-3">
                <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/80 p-3 text-xs dark:border-slate-800 dark:bg-slate-950/60">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                      <Server className="h-3 w-3" />
                      <span>Connection</span>
                    </span>
                    <Badge tone="muted" size="xs">
                      {snapshot.mode === "same-host-local" ? "Local" : "Remote"}
                    </Badge>
                  </div>

                  <div className="space-y-0.5">
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">
                      Hub URL
                    </div>
                    <div
                      title={snapshot.target.hubUrl}
                      className="truncate font-mono text-[11px] text-slate-700 dark:text-slate-300"
                    >
                      {snapshot.target.hubUrl}
                    </div>
                  </div>

                  <div className="space-y-0.5">
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">
                      Owner Key
                    </div>
                    <MonoValue
                      value={snapshot.target.expectedOwner}
                      label="Owner public key"
                      onCopied={handleCopied}
                      head={8}
                      tail={6}
                    />
                  </div>

                  <div className="space-y-0.5">
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">
                      Local Identity
                    </div>
                    <MonoValue
                      value={snapshot.session.localPublicKey}
                      label="Local public key"
                      onCopied={handleCopied}
                      head={8}
                      tail={6}
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </aside>

          {/* Main Workspace */}
          <main
            ref={mainRef}
            className="min-w-0 flex-1 overflow-y-auto px-4 py-6 lg:px-8"
          >
            <div className="mx-auto max-w-5xl space-y-5">
              {/* Global Banners */}
              {bffError && !snapshot ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/60 dark:text-rose-200"
                >
                  <span className="inline-flex items-center gap-2 break-words">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>Unable to reach local BFF: {bffError}</span>
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      void loadSnapshot(true);
                    }}
                  >
                    Retry now
                  </Button>
                </div>
              ) : null}

              {snapshot?.upstreamError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/60 dark:text-rose-200"
                >
                  <span className="inline-flex items-start gap-2 break-words">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      Hub error ({snapshot.upstreamError.status}{" "}
                      {snapshot.upstreamError.code}):{" "}
                      {snapshot.upstreamError.message}
                    </span>
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      void loadSnapshot(true);
                    }}
                  >
                    Retry now
                  </Button>
                </div>
              ) : snapshot && !snapshot.trust.verified ? (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-900 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-100"
                >
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                  <span className="break-words">
                    CRITICAL: Hub trust chain verification failed — all write
                    operations are blocked.{" "}
                    {snapshot.trust.reason ??
                      "Check Hub authority and headSignature."}
                  </span>
                </div>
              ) : null}

              {snapshot &&
              !snapshot.session.writable &&
              snapshot.session.readOnlyReason !==
                "trust-verification-failed" ? (
                <div
                  role="status"
                  className={cn(
                    "flex items-start gap-2.5 rounded-xl border px-4 py-3 text-xs font-medium",
                    snapshot.session.readOnlyReason === "not-owner"
                      ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/80 dark:bg-amber-950/50 dark:text-amber-200"
                      : "border-blue-200 bg-blue-50/70 text-blue-900 dark:border-blue-900/80 dark:bg-blue-950/50 dark:text-blue-200",
                  )}
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="break-words">
                    {snapshot.session.readOnlyMessage ??
                      "Read-only mode active; write actions are disabled."}
                  </span>
                </div>
              ) : null}

              {/* Active View or Skeleton */}
              {!snapshot ? (
                <div className="space-y-4">
                  <div className="h-14 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="h-24 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
                    <div className="h-24 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
                    <div className="h-24 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
                  </div>
                  <div className="h-56 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
                </div>
              ) : activeView === "overview" ? (
                <OverviewView
                  snapshot={snapshot}
                  onNavigate={setActiveView}
                  onCopied={handleCopied}
                />
              ) : activeView === "requests" ? (
                <RequestsView
                  snapshot={snapshot}
                  csrfToken={csrfToken}
                  filter={requestFilter}
                  onFilterChange={setRequestFilter}
                  onNavigate={setActiveView}
                  onCopied={handleCopied}
                  onToast={showToast}
                  onRefresh={() => loadSnapshot(true)}
                  onOverlayOpenChange={handleChildOverlayOpenChange}
                />
              ) : activeView === "members" ? (
                <MembersView
                  snapshot={snapshot}
                  csrfToken={csrfToken}
                  filter={memberFilter}
                  onFilterChange={setMemberFilter}
                  onCopied={handleCopied}
                  onToast={showToast}
                  onRefresh={() => loadSnapshot(true)}
                  onConfirm={setConfirmReq}
                  onOverlayOpenChange={handleChildOverlayOpenChange}
                />
              ) : (
                <AuthorityView
                  snapshot={snapshot}
                  csrfToken={csrfToken}
                  onCopied={handleCopied}
                  onToast={showToast}
                  onRefresh={() => loadSnapshot(true)}
                  onConfirm={setConfirmReq}
                  onOverlayOpenChange={handleChildOverlayOpenChange}
                />
              )}
            </div>
          </main>
        </div>

        {/* Radix Confirmation Dialog */}
        <ConfirmDialog
          request={confirmReq}
          onClose={() => {
            setConfirmReq(null);
            window.setTimeout(() => {
              flushPendingIfIdle();
            }, 0);
          }}
          onError={(msg) => {
            showToast(msg, "err");
          }}
        />

        {/* Radix Keyboard Shortcuts Dialog */}
        <ShortcutsDialog
          open={shortcutsOpen}
          onOpenChange={(open) => {
            setShortcutsOpen(open);
            if (!open) {
              window.setTimeout(() => {
                flushPendingIfIdle();
              }, 0);
            }
          }}
        />

        {/* Non-intrusive Bottom-Right Toast Stack */}
        <ToastStack toasts={toasts} onDismiss={dismissToast} />
      </div>
    </TooltipProvider>
  );
}
