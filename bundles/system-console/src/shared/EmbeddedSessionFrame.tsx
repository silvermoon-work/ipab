import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  Maximize2,
  Minimize2,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import {
  createEmbeddedSessionHostBridge,
  type EmbedControlParamsInput,
  type EmbedDegradedReason,
  type EmbedDetachDirtyPolicy,
  type EmbedErrorCode,
  type EmbedLimitsConfig,
  type EmbedSessionHandle,
  type EmbedSessionOpenRequest,
  type EmbedSessionSnapshot,
  type EmbeddedSessionFrameState,
  type EmbeddedSessionHostBridge,
  type EmbeddedSessionReadyEvent,
} from "@ipab/mcp-apps-sdk/view";
import { copyTextWithFallback } from "./clipboard.js";
import {
  safeLoopbackHref,
  shortCid,
  type ConsoleEmbedClientPort,
} from "./model.js";

const KNOWN_EMBED_ERROR_CODES = new Set<EmbedErrorCode>([
  "EMBED_FORBIDDEN",
  "EMBED_CYCLE_DETECTED",
  "EMBED_MAX_DEPTH_EXCEEDED",
  "EMBED_SELF_APP_FORBIDDEN",
  "EMBED_NESTING_FORBIDDEN",
  "EMBED_REVOKED",
  "EMBED_NO_APP_BOUND",
  "EMBED_NO_UI",
  "EMBED_SESSION_UNAVAILABLE",
  "EMBED_QUOTA_EXCEEDED",
  "EMBED_READ_ONLY",
  "EMBED_SAVE_FAILED",
]);

export interface EmbeddedSessionOpenMetadata {
  readonly supportsOpenSave: boolean;
  readonly dirty: boolean;
  readonly confirmedCid: string | null;
}

export interface EmbeddedSessionFrameProps {
  readonly request: EmbedSessionOpenRequest;
  readonly client: ConsoleEmbedClientPort;
  readonly title?: string;
  readonly controlParams?: EmbedControlParamsInput;
  readonly limits?: Partial<EmbedLimitsConfig>;
  readonly initialOpenMetadata?: EmbeddedSessionOpenMetadata | null;
  readonly confirmCloseRequested?: boolean;
  readonly onCancelCloseConfirm?: () => void;
  readonly onDirtyChange?: (isDirtyEphemeralOpen: boolean) => void;
  readonly onReady?: (event: EmbeddedSessionReadyEvent) => void;
  readonly onStatusChanged?: (snapshot: EmbedSessionSnapshot) => void;
  readonly onSnapshot?: (snapshot: EmbedSessionSnapshot) => void;
  readonly onCloseRequest?: () => void;
  readonly onOpenExternal?: (webUrl: string) => void;
  readonly onBrowseInnerFiles?: () => void;
  readonly onViewLogs?: () => void;
  readonly testId?: string;
}

function errorText(cause: unknown): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return String(cause);
}

function extractEmbedErrorCode(cause: unknown): EmbedErrorCode {
  if (cause && typeof cause === "object") {
    const rec = cause as { code?: unknown };
    if (
      typeof rec.code === "string" &&
      KNOWN_EMBED_ERROR_CODES.has(rec.code as EmbedErrorCode)
    ) {
      return rec.code as EmbedErrorCode;
    }
  }
  const text = errorText(cause);
  for (const candidate of KNOWN_EMBED_ERROR_CODES) {
    if (text.includes(candidate)) {
      return candidate;
    }
  }
  return "EMBED_SESSION_UNAVAILABLE";
}

function formatSeconds(elapsedMs: number): string {
  const seconds = elapsedMs / 1000;
  const label = Number.isInteger(seconds)
    ? String(seconds)
    : seconds.toFixed(1);
  return `${label} 秒`;
}

function buildRequestKey(request: EmbedSessionOpenRequest): string {
  if (request.kind === "session") {
    return `session:${request.sessionId}:${request.viewUri ?? ""}:${String(request.readOnly ?? false)}`;
  }
  return `target:${request.target}:${request.swarm ?? ""}:${request.appCid ?? ""}:${String(request.newSession ?? false)}:${request.viewUri ?? ""}:${String(request.readOnly ?? false)}`;
}

function getHandleWebUrl(handle: EmbedSessionHandle | null): string | null {
  if (!handle || handle.uiKind === "none") {
    return null;
  }
  return safeLoopbackHref(handle.webUrl);
}

function getModeBadgeText(
  requestKind: EmbedSessionOpenRequest["kind"],
  handle: EmbedSessionHandle,
): string {
  if (handle.attachMode === "ephemeral_spawn") {
    return "临时会话 · 关闭面板自动回收";
  }
  return requestKind === "target"
    ? "已复用运行中会话 · 关闭面板不影响原会话"
    : "已附着 · 关闭面板不终止原会话";
}

function formatCrashReason(
  reason: Extract<EmbedDegradedReason, { kind: "child-crashed" }>,
): string {
  const parts: string[] = [`状态: ${reason.status}`];
  if (reason.reason) {
    parts.push(`原因: ${reason.reason.code}`);
    if (
      reason.reason.exitCode !== undefined &&
      reason.reason.exitCode !== null
    ) {
      parts.push(`退出码: ${String(reason.reason.exitCode)}`);
    }
    if (reason.reason.signal) {
      parts.push(`信号: ${reason.reason.signal}`);
    }
  }
  return parts.join(" · ");
}

function formatDirtyCloseError(
  dirtyPolicy: EmbedDetachDirtyPolicy,
  cause: unknown,
): string {
  const detail = errorText(cause);
  if (dirtyPolicy === "save") {
    return `保存并关闭失败：${detail}。请重试保存，或选择丢弃修改 / 保留在后台。`;
  }
  if (dirtyPolicy === "discard") {
    return `丢弃修改并关闭失败：${detail}。请重试，或选择保留在后台。`;
  }
  return `保留在后台失败：${detail}。请重试。`;
}

export function EmbeddedSessionFrame({
  request,
  client,
  title,
  controlParams,
  limits,
  initialOpenMetadata = null,
  confirmCloseRequested = false,
  onCancelCloseConfirm,
  onDirtyChange,
  onReady,
  onStatusChanged,
  onSnapshot,
  onCloseRequest,
  onOpenExternal,
  onBrowseInnerFiles,
  onViewLogs,
  testId = "embedded-session-frame",
}: EmbeddedSessionFrameProps) {
  const requestKey = useMemo(() => buildRequestKey(request), [request]);
  const [retryCount, setRetryCount] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [frameState, setFrameState] = useState<EmbeddedSessionFrameState>({
    phase: "opening",
    generation: 1,
  });
  const [opened, setOpened] = useState<{
    readonly generation: number;
    readonly handle: EmbedSessionHandle;
  } | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<EmbedSessionSnapshot | null>(
    null,
  );
  const [showDirtyConfirm, setShowDirtyConfirm] = useState(false);
  const [closingBusy, setClosingBusy] = useState(false);
  const [closingPolicy, setClosingPolicy] =
    useState<EmbedDetachDirtyPolicy | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [bridgeNotice, setBridgeNotice] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<"idle" | "copied" | "error">(
    "idle",
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<EmbeddedSessionHostBridge | null>(null);
  const mountedRef = useRef(true);
  const openGenRef = useRef(0);
  const activeHandleRef = useRef<EmbedSessionHandle | null>(null);
  const detachedEmbedIdsRef = useRef<Set<string>>(new Set());
  const closingBusyRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const requestRef = useRef(request);
  requestRef.current = request;
  const limitsRef = useRef(limits);
  limitsRef.current = limits;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onStatusChangedRef = useRef(onStatusChanged);
  onStatusChangedRef.current = onStatusChanged;
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const effectiveControlParams = useMemo<EmbedControlParamsInput>(
    () => ({
      ...controlParams,
      displayMode: fullscreen
        ? "fullscreen"
        : (controlParams?.displayMode ?? "inline"),
    }),
    [controlParams, fullscreen],
  );
  const effectiveControlParamsRef = useRef(effectiveControlParams);
  effectiveControlParamsRef.current = effectiveControlParams;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [fullscreen]);

  const detachOnce = useCallback(
    async (embedId: string): Promise<void> => {
      if (detachedEmbedIdsRef.current.has(embedId)) {
        return;
      }
      detachedEmbedIdsRef.current.add(embedId);
      if (activeHandleRef.current?.embedId === embedId) {
        activeHandleRef.current = null;
      }
      try {
        await client.embedDetach({ embedId });
      } catch {
        // Detach cleanup is best-effort; never crash parent console.
      }
    },
    [client],
  );

  // Open embedded session with monotonic generation counter + AbortController
  useEffect(() => {
    const gen = ++openGenRef.current;
    const abortController = new AbortController();

    bridgeRef.current?.dispose();
    bridgeRef.current = null;
    activeHandleRef.current = null;
    closingBusyRef.current = false;

    setOpened(null);
    setLiveSnapshot(null);
    setShowDirtyConfirm(false);
    setClosingBusy(false);
    setClosingPolicy(null);
    setCloseError(null);
    setBridgeNotice(null);
    setCopyFeedback("idle");
    setFrameState({ phase: "opening", generation: gen });

    const currentRequest = requestRef.current;

    void client
      .embedOpen(currentRequest, abortController.signal)
      .then((handle) => {
        if (
          !mountedRef.current ||
          abortController.signal.aborted ||
          gen !== openGenRef.current
        ) {
          void detachOnce(handle.embedId);
          return;
        }
        activeHandleRef.current = handle;
        setOpened({ generation: gen, handle });
        if (handle.uiKind === "mcp-app") {
          setFrameState({
            phase: "mounting-http",
            generation: gen,
            handle,
            frameUrl: handle.frameUrl,
          });
        } else if (handle.uiKind === "web-app") {
          setFrameState({
            phase: "degraded",
            generation: gen,
            handle,
            reason: { kind: "web-app-only", webUrl: handle.webUrl },
          });
        } else {
          setFrameState({
            phase: "degraded",
            generation: gen,
            handle,
            reason: { kind: "no-ui" },
          });
        }
      })
      .catch((cause: unknown) => {
        if (
          !mountedRef.current ||
          abortController.signal.aborted ||
          gen !== openGenRef.current
        ) {
          return;
        }
        const code = extractEmbedErrorCode(cause);
        setFrameState({
          phase: "error",
          generation: gen,
          code,
          message: errorText(cause),
          handle: null,
        });
      });

    return () => {
      openGenRef.current += 1;
      abortController.abort();
      bridgeRef.current?.dispose();
      bridgeRef.current = null;
      const toDetach = activeHandleRef.current;
      if (toDetach) {
        void detachOnce(toDetach.embedId);
      }
    };
  }, [requestKey, retryCount, client, detachOnce]);

  // Mount SDK host bridge once the handle and (for mcp-app) iframe DOM node are ready
  useEffect(() => {
    if (!opened) return;
    if (opened.generation !== openGenRef.current) return;

    const { handle, generation } = opened;
    if (handle.uiKind !== "mcp-app") {
      return;
    }

    const iframe = iframeRef.current;
    if (!iframe) return;

    const bridge = createEmbeddedSessionHostBridge({
      handle,
      iframe,
      container: containerRef.current,
      generation,
      controlParams: effectiveControlParamsRef.current,
      ...(limitsRef.current ? { limits: limitsRef.current } : {}),
      transport: {
        rpc: (rpcReq, opts) => client.embedRpc(rpcReq, opts?.signal),
        events: (eventsReq, opts) =>
          client.embedEvents(eventsReq, opts?.signal),
      },
      onStateChange(next) {
        if (!mountedRef.current || next.generation !== openGenRef.current) {
          return;
        }
        setFrameState(next);
      },
      onReady(event) {
        if (!mountedRef.current || generation !== openGenRef.current) {
          return;
        }
        onReadyRef.current?.(event);
      },
      onStatusChanged(snapshot) {
        if (!mountedRef.current || generation !== openGenRef.current) {
          return;
        }
        setLiveSnapshot(snapshot);
        onStatusChangedRef.current?.(snapshot);
        onSnapshotRef.current?.(snapshot);
      },
      onError(err) {
        if (!mountedRef.current || generation !== openGenRef.current) {
          return;
        }
        if (err.code === "EMBED_REVOKED") {
          setFrameState({
            phase: "error",
            generation,
            code: "EMBED_REVOKED",
            message: err.message,
            handle,
          });
        } else if (err.code !== "BRIDGE_EVENTS_ERROR") {
          setBridgeNotice(err.message);
        }
      },
    });

    bridgeRef.current = bridge;
    return () => {
      bridge.dispose();
      if (bridgeRef.current === bridge) {
        bridgeRef.current = null;
      }
    };
  }, [opened, client]);

  // Propagate live theme / displayMode / sizing updates immediately to child App
  useEffect(() => {
    bridgeRef.current?.updateControlParams(effectiveControlParams);
  }, [effectiveControlParams]);

  // Derive Open save metadata ONLY from Console snapshot/events — NEVER from EmbedSessionHandle
  const effectiveOpenMeta = useMemo<EmbeddedSessionOpenMetadata | null>(() => {
    if (liveSnapshot) {
      if (liveSnapshot.mode !== "open") {
        return null;
      }
      return {
        supportsOpenSave: true,
        dirty: liveSnapshot.dirty,
        confirmedCid: liveSnapshot.confirmedCid,
      };
    }
    if (initialOpenMetadata && initialOpenMetadata.supportsOpenSave) {
      return initialOpenMetadata;
    }
    return null;
  }, [liveSnapshot, initialOpenMetadata]);

  const activeHandle: EmbedSessionHandle | null = opened?.handle ?? null;
  const isDirtyEphemeralOpen =
    activeHandle !== null &&
    activeHandle.attachMode === "ephemeral_spawn" &&
    effectiveOpenMeta !== null &&
    effectiveOpenMeta.supportsOpenSave &&
    effectiveOpenMeta.dirty;

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirtyEphemeralOpen);
  }, [isDirtyEphemeralOpen]);

  const dirtyBarVisible =
    isDirtyEphemeralOpen && (showDirtyConfirm || confirmCloseRequested);

  const safeWebUrl = useMemo(() => {
    if (
      frameState.phase === "degraded" &&
      frameState.reason.kind === "web-app-only"
    ) {
      return safeLoopbackHref(frameState.reason.webUrl);
    }
    return getHandleWebUrl(activeHandle);
  }, [frameState, activeHandle]);

  const handleRetry = useCallback(() => {
    setRetryCount((prev) => prev + 1);
  }, []);

  const handleCopyWebUrl = useCallback(async () => {
    if (!safeWebUrl) return;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const result = await copyTextWithFallback(safeWebUrl);
    if (!mountedRef.current) return;
    setCopyFeedback(result.ok ? "copied" : "error");
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setCopyFeedback("idle");
      }
      copyTimerRef.current = null;
    }, 2200);
  }, [safeWebUrl]);

  const executeClose = useCallback(
    async (dirtyPolicy?: EmbedDetachDirtyPolicy) => {
      if (closingBusyRef.current) return;
      const gen = openGenRef.current;
      closingBusyRef.current = true;
      setClosingBusy(true);
      setClosingPolicy(dirtyPolicy ?? null);
      setCloseError(null);

      const handle = activeHandleRef.current;
      if (dirtyPolicy !== undefined) {
        if (handle && !detachedEmbedIdsRef.current.has(handle.embedId)) {
          try {
            await client.embedDetach({
              embedId: handle.embedId,
              dirtyPolicy,
              graceMs: 0,
            });
          } catch (cause: unknown) {
            if (!mountedRef.current || gen !== openGenRef.current) {
              return;
            }
            closingBusyRef.current = false;
            setCloseError(formatDirtyCloseError(dirtyPolicy, cause));
            setShowDirtyConfirm(true);
            setClosingPolicy(null);
            setClosingBusy(false);
            return;
          }
          detachedEmbedIdsRef.current.add(handle.embedId);
          if (activeHandleRef.current?.embedId === handle.embedId) {
            activeHandleRef.current = null;
          }
        }
        bridgeRef.current?.dispose();
        bridgeRef.current = null;
      } else {
        bridgeRef.current?.dispose();
        bridgeRef.current = null;
        if (handle) {
          await detachOnce(handle.embedId);
        }
      }

      if (!mountedRef.current || gen !== openGenRef.current) return;
      closingBusyRef.current = false;
      setShowDirtyConfirm(false);
      setClosingPolicy(null);
      setClosingBusy(false);
      onCloseRequest?.();
    },
    [client, detachOnce, onCloseRequest],
  );

  const handleCloseClick = useCallback(() => {
    if (isDirtyEphemeralOpen) {
      if (!dirtyBarVisible) {
        setCloseError(null);
      }
      setShowDirtyConfirm(true);
      return;
    }
    void executeClose();
  }, [dirtyBarVisible, isDirtyEphemeralOpen, executeClose]);

  const handleCancelDirtyConfirm = useCallback(() => {
    setCloseError(null);
    setShowDirtyConfirm(false);
    onCancelCloseConfirm?.();
  }, [onCancelCloseConfirm]);

  const activeMcpHandle =
    opened?.handle.uiKind === "mcp-app" &&
    frameState.phase !== "degraded" &&
    frameState.phase !== "error"
      ? opened.handle
      : null;

  const frameTitle =
    title ??
    (request.kind === "session"
      ? `Session ${request.sessionId}`
      : request.target);

  const renderWebUiActions = (includeRetry: boolean) => (
    <div className="row-actions embed-card-actions">
      {includeRetry && (
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={handleRetry}
        >
          <RefreshCw size={13} aria-hidden="true" />
          重试嵌入
        </button>
      )}
      {safeWebUrl && (
        <>
          <a
            href={safeWebUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={
              includeRetry ? "btn btn-ghost btn-sm" : "btn btn-primary btn-sm"
            }
            onClick={() => {
              onOpenExternal?.(safeWebUrl);
            }}
          >
            <ExternalLink size={13} aria-hidden="true" />在 Daemon Web UI 中打开
          </a>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void handleCopyWebUrl()}
          >
            {copyFeedback === "copied" ? (
              <Check size={13} aria-hidden="true" />
            ) : (
              <Copy size={13} aria-hidden="true" />
            )}
            {copyFeedback === "copied" ? "已复制链接" : "复制链接"}
          </button>
        </>
      )}
    </div>
  );

  const renderDegradedCard = (reason: EmbedDegradedReason) => {
    if (reason.kind === "blocked-by-host-csp") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-degraded-blocked-by-host-csp"
        >
          <div className="embed-card-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>宿主安全策略限制（CSP）</strong>
          </div>
          <p className="embed-card-text">
            当前 MCP 宿主的安全策略阻止加载本地多文件应用帧（
            <span className="mono">{reason.blockedUri || "127.0.0.1"}</span>
            ，规则 <span className="mono">{reason.violatedDirective}</span>
            ），请前往 Daemon Web UI 打开完整应用。
          </p>
          {renderWebUiActions(false)}
        </div>
      );
    }

    if (reason.kind === "mount-timeout") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-degraded-mount-timeout"
        >
          <div className="embed-card-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>应用视图加载超时</strong>
          </div>
          <p className="embed-card-text">
            应用视图在 {formatSeconds(reason.elapsedMs)}{" "}
            内未完成加载（可能受宿主网络限制或应用启动较慢），请尝试重试嵌入或在
            Daemon Web UI 中打开。
          </p>
          {renderWebUiActions(true)}
        </div>
      );
    }

    if (reason.kind === "init-timeout") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-degraded-init-timeout"
        >
          <div className="embed-card-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>MCP Apps 协议握手超时</strong>
          </div>
          <p className="embed-card-text">
            应用静态资源已加载，但未在 {formatSeconds(reason.elapsedMs)} 内完成
            MCP Apps 协议握手。
          </p>
          {renderWebUiActions(true)}
        </div>
      );
    }

    if (reason.kind === "web-app-only") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-degraded-web-app-only"
        >
          <div className="embed-card-head">
            <ExternalLink size={16} aria-hidden="true" />
            <strong>Web App 独立视图</strong>
          </div>
          <p className="embed-card-text">
            该应用使用独立 Web App 协议，不支持 MCP Apps
            嵌入式桥接，请在新窗口打开完整视图。
          </p>
          {renderWebUiActions(false)}
        </div>
      );
    }

    if (reason.kind === "no-ui") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-degraded-no-ui"
        >
          <div className="embed-card-head">
            <Terminal size={16} aria-hidden="true" />
            <strong>无可视化界面</strong>
          </div>
          <p className="embed-card-text">
            该 Session 为无界面后台/工具应用，无可视化 UI。
          </p>
          {onViewLogs && (
            <div className="row-actions embed-card-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onViewLogs}
              >
                查看日志
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div
        className="embed-error-card"
        role="alert"
        data-testid="embed-degraded-child-crashed"
      >
        <div className="embed-card-head">
          <AlertTriangle size={16} aria-hidden="true" />
          <strong>子应用进程已异常退出</strong>
        </div>
        <p className="embed-card-text">
          嵌入式应用进程已终止（{formatCrashReason(reason)}
          ）。该故障仅限于当前面板，不影响 System Console 其余视图。
        </p>
        <div className="row-actions embed-card-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleRetry}
          >
            <RefreshCw size={13} aria-hidden="true" />
            重新打开
          </button>
          {onViewLogs && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onViewLogs}
            >
              查看日志
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderErrorCard = (code: EmbedErrorCode, message: string) => {
    if (code === "EMBED_NO_APP_BOUND") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-error-no-app-bound"
        >
          <div className="embed-card-head">
            <FolderOpen size={16} aria-hidden="true" />
            <strong>尚未绑定默认打开应用</strong>
          </div>
          <p className="embed-card-text">
            该 Bundle 尚未绑定默认应用，可点击「进入内部文件」浏览内容，或通过{" "}
            <code className="mono">ipab app associate</code> 绑定默认打开应用。
          </p>
          {onBrowseInnerFiles && (
            <div className="row-actions embed-card-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={onBrowseInnerFiles}
              >
                <FolderOpen size={13} aria-hidden="true" />
                进入内部文件
              </button>
            </div>
          )}
        </div>
      );
    }

    if (code === "EMBED_NO_UI") {
      return (
        <div
          className="embed-degraded-card"
          role="status"
          data-testid="embed-error-no-ui"
        >
          <div className="embed-card-head">
            <Terminal size={16} aria-hidden="true" />
            <strong>无可视化界面</strong>
          </div>
          <p className="embed-card-text">
            该 Session 为无界面后台/工具应用，无可视化 UI。
          </p>
          {onViewLogs && (
            <div className="row-actions embed-card-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onViewLogs}
              >
                查看日志
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div
        className="embed-error-card"
        role="alert"
        data-testid={`embed-error-${code}`}
      >
        <div className="embed-card-head">
          <AlertTriangle size={16} aria-hidden="true" />
          <strong>无法嵌入应用视图（{code}）</strong>
        </div>
        <p className="embed-card-text">{message}</p>
        {renderWebUiActions(true)}
      </div>
    );
  };

  return (
    <section
      className={
        fullscreen ? "embed-frame embed-frame-fullscreen" : "embed-frame"
      }
      aria-label={`嵌入式应用视图 ${frameTitle}`}
      data-testid={testId}
      data-embed-phase={frameState.phase}
    >
      <header className="embed-toolbar">
        <div className="embed-toolbar-meta">
          <span className="embed-toolbar-title" title={frameTitle}>
            {frameTitle}
          </span>
          {activeHandle && (
            <span
              className={
                activeHandle.attachMode === "ephemeral_spawn"
                  ? "badge badge-warn"
                  : "badge swarm-scope-badge"
              }
              data-testid="embed-mode-badge"
            >
              {getModeBadgeText(request.kind, activeHandle)}
            </span>
          )}
          {effectiveOpenMeta?.supportsOpenSave && effectiveOpenMeta.dirty && (
            <span className="badge badge-warn" data-testid="embed-dirty-badge">
              Unsaved
            </span>
          )}
          {effectiveOpenMeta?.supportsOpenSave &&
            effectiveOpenMeta.confirmedCid && (
              <span
                className="badge badge-muted mono"
                data-testid="embed-confirmed-cid"
                title={effectiveOpenMeta.confirmedCid}
              >
                {shortCid(effectiveOpenMeta.confirmedCid)}
              </span>
            )}
        </div>

        <div className="embed-toolbar-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="刷新"
            title="刷新"
            disabled={closingBusy}
            onClick={handleRetry}
          >
            <RefreshCw size={13} aria-hidden="true" />
            刷新
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={fullscreen ? "退出全屏" : "全屏展开"}
            title={fullscreen ? "退出全屏" : "全屏展开"}
            onClick={() => {
              setFullscreen((prev) => !prev);
            }}
          >
            {fullscreen ? (
              <Minimize2 size={13} aria-hidden="true" />
            ) : (
              <Maximize2 size={13} aria-hidden="true" />
            )}
            {fullscreen ? "退出全屏" : "全屏展开"}
          </button>
          {safeWebUrl && (
            <a
              href={safeWebUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-ghost btn-sm"
              aria-label="独立窗口打开"
              title="独立窗口打开"
              onClick={() => {
                onOpenExternal?.(safeWebUrl);
              }}
            >
              <ExternalLink size={13} aria-hidden="true" />
              独立窗口打开
            </a>
          )}
          {onCloseRequest && (
            <button
              type="button"
              className="icon-btn"
              aria-label="关闭嵌入面板"
              title="关闭嵌入面板"
              disabled={closingBusy}
              onClick={handleCloseClick}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      {dirtyBarVisible && (
        <div
          className="embed-dirty-bar"
          role="region"
          aria-label="未保存修改确认"
          data-testid="embed-dirty-confirm"
        >
          <span className="embed-dirty-text">
            {closingPolicy === "save"
              ? "正在保存修改并关闭临时会话…"
              : closingBusy
                ? "正在关闭临时会话…"
                : "当前临时会话包含未保存修改，关闭前请选择处理方式："}
          </span>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={closingBusy}
              onClick={() => void executeClose("save")}
            >
              {closingPolicy === "save" ? "正在保存…" : "保存并关闭"}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={closingBusy}
              onClick={() => void executeClose("discard")}
            >
              {closingPolicy === "discard" ? "正在关闭…" : "丢弃修改并关闭"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={closingBusy}
              onClick={() => void executeClose("keep-detached")}
            >
              {closingPolicy === "keep-detached" ? "正在保留…" : "保留在后台"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={closingBusy}
              onClick={handleCancelDirtyConfirm}
            >
              取消
            </button>
          </div>
          {closeError && (
            <div
              className="alert-banner"
              role="alert"
              data-testid="embed-dirty-error"
              style={{ flexBasis: "100%" }}
            >
              {closeError}
            </div>
          )}
        </div>
      )}

      {bridgeNotice && (
        <div className="embed-inline-notice" role="status">
          <span>{bridgeNotice}</span>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭提示"
            onClick={() => {
              setBridgeNotice(null);
            }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      <div ref={containerRef} className="embed-stage">
        {frameState.phase === "opening" && (
          <div className="embed-loading" role="status">
            <span className="muted">正在连接应用会话…</span>
          </div>
        )}

        {(frameState.phase === "mounting-http" ||
          frameState.phase === "initializing") && (
          <div className="embed-loading-bar" role="status">
            <span className="muted">
              {frameState.phase === "mounting-http"
                ? "正在加载应用静态视图…"
                : "正在完成 MCP Apps 协议握手…"}
            </span>
          </div>
        )}

        {activeMcpHandle && (
          <iframe
            key={activeMcpHandle.embedId}
            ref={iframeRef}
            sandbox="allow-scripts allow-forms"
            title={frameTitle}
            className="embed-iframe"
            data-testid="embed-iframe"
          />
        )}

        {frameState.phase === "degraded" &&
          renderDegradedCard(frameState.reason)}

        {frameState.phase === "error" &&
          renderErrorCard(frameState.code, frameState.message)}
      </div>
    </section>
  );
}
