import {
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownRequestReason,
} from "@ipab/app-protocol";

export const GRACEFUL_SHUTDOWN_FALLBACK_REASON =
  "graceful_shutdown_fallback" as const;

export const LEGACY_OPEN_APP_NO_SHUTDOWN_HANDLER_REASON =
  "该存量 Open 应用未注册协商退出处理器，直接断开通道可能导致未保存编辑丢失；请回到应用内手动关闭，或显式执行「强制终止」。";

export const LEGACY_NON_MCP_NO_CHANNEL_REASON =
  "该存量应用未注册协商退出处理器且无安全关闭通道，进程仍在运行；请手动结束或显式执行「强制终止」。";

export type LegacyShutdownCategory =
  "A1_open_session" | "A2_mcp_channel" | "B_non_mcp";

export type LegacyShutdownClassification =
  | {
      readonly category: "A1_open_session";
      readonly action: "reject";
      readonly code: "LEGACY_APP_NO_SHUTDOWN_HANDLER";
      readonly reason: string;
    }
  | {
      readonly category: "A2_mcp_channel";
      readonly action: "close_channel";
      readonly closeReason: typeof GRACEFUL_SHUTDOWN_FALLBACK_REASON;
    }
  | {
      readonly category: "B_non_mcp";
      readonly action: "unhandled_no_channel";
      readonly cliCode: "LEGACY_NON_MCP_NO_CHANNEL";
      readonly daemonCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER";
      readonly reason: string;
    };

export function clampShutdownGraceMs(rawGraceMs: number): number {
  return Math.min(
    IPAB_SHUTDOWN_GRACE_MAX_MS,
    Math.max(IPAB_SHUTDOWN_GRACE_MIN_MS, Math.trunc(rawGraceMs)),
  );
}

/**
 * Shared Category A1 / A2 / B classifier for legacy Apps that respond
 * `unhandled` to `lifecycle.shutdown.request`. Both Daemon-origin
 * (`SessionRegistry.requestGracefulShutdown`) and CLI-origin (`runPreparedApp`)
 * use this single source of truth to preserve ZERO implicit SIGTERM/SIGKILL.
 */
export function classifyLegacyUnhandledShutdown(params: {
  readonly openSessionActivated: boolean;
  readonly hasMcpChannel: boolean;
}): LegacyShutdownClassification {
  if (params.openSessionActivated) {
    return {
      category: "A1_open_session",
      action: "reject",
      code: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
      reason: LEGACY_OPEN_APP_NO_SHUTDOWN_HANDLER_REASON,
    };
  }
  if (params.hasMcpChannel) {
    return {
      category: "A2_mcp_channel",
      action: "close_channel",
      closeReason: GRACEFUL_SHUTDOWN_FALLBACK_REASON,
    };
  }
  return {
    category: "B_non_mcp",
    action: "unhandled_no_channel",
    cliCode: "LEGACY_NON_MCP_NO_CHANNEL",
    daemonCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
    reason: LEGACY_NON_MCP_NO_CHANNEL_REASON,
  };
}

export function createShutdownRequestFrame(params: {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt: string;
}): ShutdownRequestFrame {
  return {
    version: 1,
    kind: "lifecycle.shutdown.request",
    requestId: params.requestId,
    reason: params.reason,
    graceMs: clampShutdownGraceMs(params.graceMs),
    requestedAt: params.requestedAt,
  };
}

export function createShutdownCancelFrame(
  requestId: string,
): ShutdownCancelFrame {
  return {
    version: 1,
    kind: "lifecycle.shutdown.cancel",
    requestId,
  };
}

export type ShutdownTimeoutPhase =
  "negotiation_response" | "process_exit" | "run_finalization";

export interface ShutdownTimeoutPhaseProjection {
  readonly processExited: boolean;
  readonly canForceKill: boolean;
  readonly allowedActions: readonly ("status" | "retry" | "kill")[];
  readonly verifiedError: string;
  readonly httpError: (sessionId: string) => string;
  readonly mcpText: (sessionId: string) => string;
  readonly browserError: (sessionId: string) => string;
}

export function describeShutdownTimeoutPhase(
  phase: ShutdownTimeoutPhase | null,
): ShutdownTimeoutPhaseProjection {
  if (phase === "run_finalization") {
    return {
      processExited: true,
      canForceKill: false,
      allowedActions: ["status", "retry"],
      verifiedError:
        "Application process exited, but host run finalization did not complete within grace period. Inspect status or retry close.",
      httpError: (sessionId) =>
        `Session "${sessionId}" process exited, but host run finalization timed out (run_finalization); no force kill needed. Check status or retry "ipab session close ${sessionId}".`,
      mcpText: (sessionId) =>
        `Session ${sessionId} process exited, but host run finalization timed out (run_finalization); no force kill needed. Check status or retry session_close.`,
      browserError: (sessionId) =>
        `Session "${sessionId}" process exited, but host run finalization timed out; no force kill needed. Check status or retry close.`,
    };
  }
  if (phase === "process_exit") {
    return {
      processExited: false,
      canForceKill: true,
      allowedActions: ["retry", "kill"],
      verifiedError:
        "Application accepted shutdown but did not exit within grace period.",
      httpError: (sessionId) =>
        `Session "${sessionId}" timed out during graceful shutdown (process_exit); host did not force kill. Retry or run "ipab session kill ${sessionId}".`,
      mcpText: (sessionId) =>
        `Session ${sessionId} timed out during graceful shutdown (process_exit); host did not force kill. Retry or call session_kill to force terminate.`,
      browserError: (sessionId) =>
        `Session "${sessionId}" timed out during graceful shutdown (process_exit); host did not force kill.`,
    };
  }
  const label = phase ?? "unknown";
  return {
    processExited: false,
    canForceKill: true,
    allowedActions: ["retry", "kill"],
    verifiedError:
      "Application did not respond to shutdown request within grace period.",
    httpError: (sessionId) =>
      `Session "${sessionId}" timed out during graceful shutdown (${label}); host did not force kill. Retry or run "ipab session kill ${sessionId}".`,
    mcpText: (sessionId) =>
      `Session ${sessionId} timed out during graceful shutdown (${label}); host did not force kill. Retry or call session_kill to force terminate.`,
    browserError: (sessionId) =>
      `Session "${sessionId}" timed out during graceful shutdown (${label}); host did not force kill.`,
  };
}

export async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  extraRaces: readonly Promise<T>[] = [],
): Promise<
  { readonly timedOut: false; readonly value: T } | { readonly timedOut: true }
> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      ...extraRaces.map((race) =>
        race.then((value) => ({ timedOut: false as const, value })),
      ),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          resolve({ timedOut: true });
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
