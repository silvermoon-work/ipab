export const IPAB_EMBED_CHANNEL_NAME = "ipab.embed/v1" as const;
export const IPAB_EMBED_CAPABILITY = "session.embed" as const;
export const IPAB_EMBED_SHELL_PROTOCOL = "ipab:embed/v1" as const;

export const EMBEDDED_SESSION_HOST_INFO = Object.freeze({
  name: "ipab-embedded-session-host",
  version: "0.1.0",
} as const);

export type EmbedAttachMode = "attach" | "ephemeral_spawn";
export type EmbedUiKind = "mcp-app" | "web-app" | "none";

export type EmbedSessionStatus =
  | "starting"
  | "active"
  | "detached"
  | "disconnected"
  | "closing"
  | "finished"
  | "interrupted"
  | "crashed";

export type EmbedSessionStatusReasonCode =
  | "completed"
  | "user_cancelled"
  | "idle_timeout"
  | "embed_parent_cleanup"
  | "daemon_shutdown"
  | "channel_disconnected"
  | "daemon_restart_lost_process"
  | "daemon_restart_lost_ipc"
  | "app_exit_nonzero"
  | "app_error"
  | "external_interrupt"
  | "legacy_unknown";

export type EmbedSessionStatusReasonSource =
  "app_exit" | "cli_ack" | "daemon" | "startup_probe" | "migration";

export interface EmbedSessionStatusReason {
  readonly code: EmbedSessionStatusReasonCode;
  readonly source: EmbedSessionStatusReasonSource;
  readonly observedAt: string;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export interface EmbedSessionViewSpec {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly assetRoot?: string;
  readonly assetEntry?: string;
}

export interface EmbedSessionSnapshot {
  readonly sessionId: string;
  readonly mode: "open" | "exec";
  readonly status: EmbedSessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly readOnly: boolean;
  readonly confirmedCid: string | null;
  /** The last saved Bundle independently retained by this attachment's parent run. */
  readonly retainedBundleCid?: string;
  readonly dirty: boolean;
  readonly pendingDraft: object | null;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly preferredViewUri: string | null;
  readonly views: readonly EmbedSessionViewSpec[];
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
  readonly updatedAt: string;
  readonly reason?: EmbedSessionStatusReason;
  readonly endedAt?: string | null;
}

export type EmbedErrorCode =
  | "EMBED_FORBIDDEN"
  | "EMBED_CYCLE_DETECTED"
  | "EMBED_MAX_DEPTH_EXCEEDED"
  | "EMBED_SELF_APP_FORBIDDEN"
  | "EMBED_NESTING_FORBIDDEN"
  | "EMBED_REVOKED"
  | "EMBED_NO_APP_BOUND"
  | "EMBED_NO_UI"
  | "EMBED_SESSION_UNAVAILABLE"
  | "EMBED_QUOTA_EXCEEDED"
  | "EMBED_READ_ONLY"
  | "EMBED_SAVE_FAILED";

export interface EmbedSessionAttachSpec {
  readonly kind: "session";
  readonly sessionId: string;
  readonly viewUri: string | null;
  readonly readOnly: boolean;
}

export interface EmbedSessionTargetSpec {
  readonly kind: "target";
  readonly target: string;
  readonly swarm: string | null;
  readonly appCid: string | null;
  readonly newSession: boolean;
  readonly viewUri: string | null;
  readonly readOnly: boolean;
}

export type EmbedSessionOpenSpec =
  EmbedSessionAttachSpec | EmbedSessionTargetSpec;

export type EmbedSessionAttachRequest = {
  readonly kind: "session";
  readonly sessionId: string;
} & Partial<Omit<EmbedSessionAttachSpec, "kind" | "sessionId">>;

export type EmbedSessionTargetRequest = {
  readonly kind: "target";
  readonly target: string;
} & Partial<Omit<EmbedSessionTargetSpec, "kind" | "target">>;

export type EmbedSessionOpenRequest =
  EmbedSessionAttachRequest | EmbedSessionTargetRequest;

export interface EmbedSessionHandleBase {
  readonly embedId: string;
  readonly childSessionId: string;
  readonly attachMode: EmbedAttachMode;
  readonly status: EmbedSessionStatus;
  readonly readOnly: boolean;
}

export type EmbedMcpAppSessionHandle = EmbedSessionHandleBase & {
  readonly uiKind: "mcp-app";
  readonly viewUri: string;
  readonly frameUrl: string;
  readonly embedShellUrl: string;
  readonly webUrl: string;
  readonly prefersBorder: boolean;
};

export type EmbedWebAppSessionHandle = EmbedSessionHandleBase & {
  readonly uiKind: "web-app";
  readonly webUrl: string;
};

export type EmbedHeadlessSessionHandle = EmbedSessionHandleBase & {
  readonly uiKind: "none";
};

export type EmbedSessionHandle =
  | EmbedMcpAppSessionHandle
  | EmbedWebAppSessionHandle
  | EmbedHeadlessSessionHandle;

export type EmbedWidthPolicy =
  { readonly kind: "fill" } | { readonly kind: "fixed"; readonly px: number };

export interface EmbedFixedSizingPolicy {
  readonly mode: "fixed";
  readonly width: EmbedWidthPolicy;
  readonly height: number;
}

export interface EmbedAutoHeightSizingPolicy {
  readonly mode: "auto-height";
  readonly width: EmbedWidthPolicy;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly initialHeight: number;
}

export type EmbedSizingPolicy =
  EmbedFixedSizingPolicy | EmbedAutoHeightSizingPolicy;

export type EmbedSizingPolicyInput =
  | ({ readonly mode: "fixed"; readonly height: number } & Partial<
      Omit<EmbedFixedSizingPolicy, "mode" | "height">
    >)
  | ({ readonly mode: "auto-height" } & Partial<
      Omit<EmbedAutoHeightSizingPolicy, "mode">
    >);

export type EmbedDisplayMode = "inline" | "pip" | "fullscreen";
export type EmbedTheme = "light" | "dark" | "system";

export interface EmbedControlParams {
  readonly sizing: EmbedSizingPolicy;
  readonly displayMode: EmbedDisplayMode;
  readonly theme: EmbedTheme;
  readonly readOnly: boolean;
}

export type EmbedControlParamsInput = Omit<
  Partial<EmbedControlParams>,
  "sizing"
> & {
  readonly sizing?: EmbedSizingPolicyInput;
};

export const DEFAULT_EMBED_AUTO_HEIGHT_SIZING: EmbedAutoHeightSizingPolicy =
  Object.freeze({
    mode: "auto-height",
    width: Object.freeze({ kind: "fill" } as const),
    minHeight: 120,
    maxHeight: 4096,
    initialHeight: 320,
  });

export const DEFAULT_EMBED_CONTROL_PARAMS: EmbedControlParams = Object.freeze({
  sizing: DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  displayMode: "inline",
  theme: "system",
  readOnly: false,
});

export type EmbedContainerDimensions =
  | {
      readonly mode: "fixed";
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly mode: "auto-height";
      readonly width: number;
      readonly maxHeight: number;
    };

export type EmbeddedContainerDimensionsWire =
  | { readonly width: number; readonly height: number }
  | { readonly width: number; readonly maxHeight: number };

export interface McpAppIpabHostExtension {
  readonly embedded: true;
  readonly readOnly: boolean;
}

export interface EmbeddedHostContextPayload {
  readonly theme: "light" | "dark";
  readonly displayMode: EmbedDisplayMode;
  readonly containerDimensions: EmbeddedContainerDimensionsWire;
  readonly ipab: McpAppIpabHostExtension;
}

export type EmbedShellParentMessage = {
  readonly protocol: typeof IPAB_EMBED_SHELL_PROTOCOL;
  readonly type: "control";
  readonly embedId: string;
  readonly params: EmbedControlParamsInput;
};

export type EmbedShellChildMessage =
  | {
      readonly protocol: typeof IPAB_EMBED_SHELL_PROTOCOL;
      readonly type: "ready";
      readonly embedId: string;
      readonly childSessionId: string;
      readonly viewUri: string;
    }
  | {
      readonly protocol: typeof IPAB_EMBED_SHELL_PROTOCOL;
      readonly type: "size-changed";
      readonly embedId: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly protocol: typeof IPAB_EMBED_SHELL_PROTOCOL;
      readonly type: "status-changed";
      readonly embedId: string;
      readonly snapshot: EmbedSessionSnapshot;
    }
  | {
      readonly protocol: typeof IPAB_EMBED_SHELL_PROTOCOL;
      readonly type: "error";
      readonly embedId: string;
      readonly code: EmbedErrorCode;
      readonly message: string;
    }
  | {
      readonly protocol: typeof IPAB_EMBED_SHELL_PROTOCOL;
      readonly type: "closed";
      readonly embedId: string;
      readonly childSessionId: string;
      readonly status: EmbedSessionStatus;
      readonly reason: EmbedSessionStatusReason | null;
    };

export type EmbedDetachDirtyPolicy = "negotiate-close" | "keep-detached";

export interface EmbedDetachSpec {
  readonly embedId: string;
  readonly dirtyPolicy: EmbedDetachDirtyPolicy;
  readonly graceMs: number;
}

export type EmbedDetachRequest = {
  readonly embedId: string;
} & Partial<Omit<EmbedDetachSpec, "embedId">>;

export type EmbedDetachOutcome =
  | { readonly kind: "detached" }
  | { readonly kind: "grace-scheduled"; readonly deadlineMs: number }
  | { readonly kind: "closed" }
  | { readonly kind: "kept-dirty-detached"; readonly reason?: string };

export interface EmbedDetachResult {
  readonly embedId: string;
  readonly childSessionId: string;
  readonly outcome: EmbedDetachOutcome;
}

export interface EmbedJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface EmbedJsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type EmbedJsonRpcResponse =
  | {
      readonly jsonrpc: "2.0";
      readonly id: string | number | null;
      readonly result: unknown;
    }
  | {
      readonly jsonrpc: "2.0";
      readonly id: string | number | null;
      readonly error: EmbedJsonRpcError;
    };

export interface EmbedRpcRequest {
  readonly embedId: string;
  readonly payload: EmbedJsonRpcRequest;
}

export interface EmbedRpcResponse {
  readonly embedId: string;
  readonly payload: EmbedJsonRpcResponse;
}

export interface EmbedEventsSpec {
  readonly embedId: string;
  readonly afterSeq: number;
  readonly timeoutMs: number;
}

export type EmbedEventsRequest = {
  readonly embedId: string;
} & Partial<Omit<EmbedEventsSpec, "embedId">>;

export type EmbedControlEvent =
  | {
      readonly kind: "session-state";
      readonly seq: number;
      readonly status: EmbedSessionStatus;
    }
  | {
      readonly kind: "views-changed";
      readonly seq: number;
      readonly viewUris: readonly string[];
    }
  | {
      readonly kind: "embed-revoked";
      readonly seq: number;
      readonly reason: string;
    };

export interface EmbedEventsResponse {
  readonly embedId: string;
  readonly seq: number;
  readonly snapshot: EmbedSessionSnapshot;
  readonly events: readonly EmbedControlEvent[];
}

export interface EmbedLimitsConfig {
  /** @deprecated Parsed for legacy peers only. New hosts authorize each parent independently. */
  readonly maxEmbedDepth: number;
  readonly maxEmbedsPerParent: number;
  readonly ephemeralCleanupGraceMs: number;
  readonly httpMountTimeoutMs: number;
  readonly initHandshakeTimeoutMs: number;
  readonly eventPollTimeoutMs: number;
  readonly maxDiscreteEventsPerEmbed: number;
  readonly surfaceTokenTtlMs: number;
  readonly maxAutoHeightPx: number;
}

export const DEFAULT_EMBED_LIMITS_CONFIG: EmbedLimitsConfig = Object.freeze({
  maxEmbedDepth: 1,
  maxEmbedsPerParent: 4,
  ephemeralCleanupGraceMs: 1_500,
  httpMountTimeoutMs: 3_000,
  initHandshakeTimeoutMs: 8_000,
  eventPollTimeoutMs: 20_000,
  maxDiscreteEventsPerEmbed: 32,
  surfaceTokenTtlMs: 900_000,
  maxAutoHeightPx: 8_192,
});

export type EmbedDegradedReason =
  | {
      readonly kind: "blocked-by-host-csp";
      readonly violatedDirective: string;
      readonly blockedUri: string;
    }
  | {
      readonly kind: "mount-timeout";
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "init-timeout";
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "web-app-only";
      readonly webUrl: string;
    }
  | {
      readonly kind: "no-ui";
    }
  | {
      readonly kind: "child-crashed";
      readonly status: EmbedSessionStatus;
      readonly reason: EmbedSessionStatusReason | null;
    };

export type EmbeddedSessionFrameState =
  | {
      readonly phase: "opening";
      readonly generation: number;
    }
  | {
      readonly phase: "mounting-http";
      readonly generation: number;
      readonly handle: EmbedMcpAppSessionHandle;
      readonly frameUrl: string;
    }
  | {
      readonly phase: "initializing";
      readonly generation: number;
      readonly handle: EmbedMcpAppSessionHandle;
    }
  | {
      readonly phase: "ready";
      readonly generation: number;
      readonly handle: EmbedMcpAppSessionHandle;
      readonly appliedHeightPx: number;
    }
  | {
      readonly phase: "degraded";
      readonly generation: number;
      readonly handle: EmbedSessionHandle;
      readonly reason: EmbedDegradedReason;
    }
  | {
      readonly phase: "error";
      readonly generation: number;
      readonly code: EmbedErrorCode;
      readonly message: string;
      readonly handle: EmbedSessionHandle | null;
    };

function assertPositiveFinite(value: number, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${fieldName} must be a finite positive number.`);
  }
  return value;
}

function assertNonNegativeFinite(value: number, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${fieldName} must be a finite non-negative number.`);
  }
  return value;
}

function assertNonNegativeSafeInteger(
  value: number,
  fieldName: string,
): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${fieldName} must be a non-negative safe integer.`);
  }
  return value;
}

function assertPositiveSafeInteger(value: number, fieldName: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${fieldName} must be a positive safe integer.`);
  }
  return value;
}

function assertNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`${fieldName} must be a non-empty string.`);
  }
  return trimmed;
}

function normalizeOptionalNullableString(
  value: string | null | undefined,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveWidthPolicy(width?: EmbedWidthPolicy): EmbedWidthPolicy {
  if (width === undefined || width.kind === "fill") {
    return { kind: "fill" };
  }
  return {
    kind: "fixed",
    px: assertPositiveFinite(width.px, "width.px"),
  };
}

export function normalizeEmbedSessionOpenRequest(
  request: EmbedSessionOpenRequest,
): EmbedSessionOpenSpec {
  if (request.kind === "session") {
    return {
      kind: "session",
      sessionId: assertNonEmptyString(request.sessionId, "sessionId"),
      viewUri: normalizeOptionalNullableString(request.viewUri),
      readOnly: request.readOnly ?? false,
    };
  }
  return {
    kind: "target",
    target: assertNonEmptyString(request.target, "target"),
    swarm: normalizeOptionalNullableString(request.swarm),
    appCid: normalizeOptionalNullableString(request.appCid),
    newSession: request.newSession ?? false,
    viewUri: normalizeOptionalNullableString(request.viewUri),
    readOnly: request.readOnly ?? false,
  };
}

export function resolveEmbedSizingPolicy(
  input?: EmbedSizingPolicyInput,
): EmbedSizingPolicy {
  if (input === undefined) {
    return {
      mode: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.mode,
      width: { kind: "fill" },
      minHeight: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.minHeight,
      maxHeight: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.maxHeight,
      initialHeight: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.initialHeight,
    };
  }
  const width = resolveWidthPolicy(input.width);
  if (input.mode === "fixed") {
    return {
      mode: "fixed",
      width,
      height: assertPositiveFinite(input.height, "sizing.height"),
    };
  }
  const minHeight = assertPositiveFinite(
    input.minHeight ?? DEFAULT_EMBED_AUTO_HEIGHT_SIZING.minHeight,
    "sizing.minHeight",
  );
  const maxHeight = assertPositiveFinite(
    input.maxHeight ?? DEFAULT_EMBED_AUTO_HEIGHT_SIZING.maxHeight,
    "sizing.maxHeight",
  );
  if (minHeight > maxHeight) {
    throw new RangeError(
      `sizing.minHeight (${String(minHeight)}) must be less than or equal to sizing.maxHeight (${String(maxHeight)}).`,
    );
  }
  const rawInitial =
    input.initialHeight !== undefined
      ? assertPositiveFinite(input.initialHeight, "sizing.initialHeight")
      : DEFAULT_EMBED_AUTO_HEIGHT_SIZING.initialHeight;
  const initialHeight = Math.min(maxHeight, Math.max(minHeight, rawInitial));
  return {
    mode: "auto-height",
    width,
    minHeight,
    maxHeight,
    initialHeight,
  };
}

export function resolveEmbedControlParams(
  input?: EmbedControlParamsInput,
): EmbedControlParams {
  if (input === undefined) {
    return {
      sizing: resolveEmbedSizingPolicy(),
      displayMode: DEFAULT_EMBED_CONTROL_PARAMS.displayMode,
      theme: DEFAULT_EMBED_CONTROL_PARAMS.theme,
      readOnly: DEFAULT_EMBED_CONTROL_PARAMS.readOnly,
    };
  }
  return {
    sizing: resolveEmbedSizingPolicy(input.sizing),
    displayMode: input.displayMode ?? DEFAULT_EMBED_CONTROL_PARAMS.displayMode,
    theme: input.theme ?? DEFAULT_EMBED_CONTROL_PARAMS.theme,
    readOnly: input.readOnly ?? DEFAULT_EMBED_CONTROL_PARAMS.readOnly,
  };
}

export function resolveEmbedLimitsConfig(
  input?: Partial<EmbedLimitsConfig>,
): EmbedLimitsConfig {
  if (input === undefined) {
    return { ...DEFAULT_EMBED_LIMITS_CONFIG };
  }
  return {
    maxEmbedDepth: assertNonNegativeSafeInteger(
      input.maxEmbedDepth ?? DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedDepth,
      "limits.maxEmbedDepth",
    ),
    maxEmbedsPerParent: assertPositiveSafeInteger(
      input.maxEmbedsPerParent ??
        DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedsPerParent,
      "limits.maxEmbedsPerParent",
    ),
    ephemeralCleanupGraceMs: assertNonNegativeSafeInteger(
      input.ephemeralCleanupGraceMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.ephemeralCleanupGraceMs,
      "limits.ephemeralCleanupGraceMs",
    ),
    httpMountTimeoutMs: assertPositiveSafeInteger(
      input.httpMountTimeoutMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.httpMountTimeoutMs,
      "limits.httpMountTimeoutMs",
    ),
    initHandshakeTimeoutMs: assertPositiveSafeInteger(
      input.initHandshakeTimeoutMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.initHandshakeTimeoutMs,
      "limits.initHandshakeTimeoutMs",
    ),
    eventPollTimeoutMs: assertPositiveSafeInteger(
      input.eventPollTimeoutMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.eventPollTimeoutMs,
      "limits.eventPollTimeoutMs",
    ),
    maxDiscreteEventsPerEmbed: assertPositiveSafeInteger(
      input.maxDiscreteEventsPerEmbed ??
        DEFAULT_EMBED_LIMITS_CONFIG.maxDiscreteEventsPerEmbed,
      "limits.maxDiscreteEventsPerEmbed",
    ),
    surfaceTokenTtlMs: assertPositiveSafeInteger(
      input.surfaceTokenTtlMs ?? DEFAULT_EMBED_LIMITS_CONFIG.surfaceTokenTtlMs,
      "limits.surfaceTokenTtlMs",
    ),
    maxAutoHeightPx: assertPositiveSafeInteger(
      input.maxAutoHeightPx ?? DEFAULT_EMBED_LIMITS_CONFIG.maxAutoHeightPx,
      "limits.maxAutoHeightPx",
    ),
  };
}

function assertEmbedDetachDirtyPolicy(
  value: EmbedDetachDirtyPolicy | undefined,
): EmbedDetachDirtyPolicy {
  if (value === undefined) {
    return "negotiate-close";
  }
  const candidate: unknown = value;
  if (candidate === "negotiate-close" || candidate === "keep-detached") {
    return candidate;
  }
  if (candidate === "save" || candidate === "discard") {
    throw new RangeError(
      `dirtyPolicy "${candidate}" is no longer supported; use "negotiate-close" to let the child app handle shutdown or "keep-detached" to keep it running in the background.`,
    );
  }
  throw new RangeError(
    `dirtyPolicy must be "negotiate-close" or "keep-detached" (received ${String(candidate)}).`,
  );
}

export function resolveEmbedDetachRequest(
  request: EmbedDetachRequest,
  limits: EmbedLimitsConfig = DEFAULT_EMBED_LIMITS_CONFIG,
): EmbedDetachSpec {
  return {
    embedId: assertNonEmptyString(request.embedId, "embedId"),
    dirtyPolicy: assertEmbedDetachDirtyPolicy(request.dirtyPolicy),
    graceMs: assertNonNegativeFinite(
      request.graceMs ?? limits.ephemeralCleanupGraceMs,
      "graceMs",
    ),
  };
}

export function resolveEmbedEventsRequest(
  request: EmbedEventsRequest,
  limits: EmbedLimitsConfig = DEFAULT_EMBED_LIMITS_CONFIG,
): EmbedEventsSpec {
  return {
    embedId: assertNonEmptyString(request.embedId, "embedId"),
    afterSeq: assertNonNegativeSafeInteger(request.afterSeq ?? 0, "afterSeq"),
    timeoutMs: assertNonNegativeFinite(
      request.timeoutMs ?? limits.eventPollTimeoutMs,
      "timeoutMs",
    ),
  };
}
