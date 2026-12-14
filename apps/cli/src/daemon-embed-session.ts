import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { JsonRpcMessage } from "@ipab/app-sdk";
import type {
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "@ipab/app-sdk/protocol";
import type {
  CallToolResult,
  ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { CID } from "multiformats/cid";
import {
  DEFAULT_STATIC_ASSET_CSP_POLICY,
  resolveStaticAssetCspPolicy,
  type StaticAssetCspPolicy,
} from "./daemon-static-assets.js";
import type {
  AppToolSpec,
  AppViewSpec,
  ResolvedOpenTarget,
  SessionBrowserSnapshot,
  SessionFetchViewResult,
  SessionStateEvent,
  SessionStatus,
  SessionStatusReason,
} from "./daemon-session-registry.js";
import { HostError } from "./host-error.js";

export {
  DEFAULT_STATIC_ASSET_CSP_POLICY,
  resolveStaticAssetCspPolicy,
  type StaticAssetCspPolicy,
};

export const IPAB_EMBED_CHANNEL_NAME = "ipab.embed/v1" as const;
export const IPAB_EMBED_CAPABILITY = "session.embed" as const;
export const EMBED_SHELL_PROTOCOL = "ipab:embed/v1" as const;
export const BUILTIN_CONSOLE_URI = "builtin://console" as const;
export const EMBED_TOKEN_HEADER_NAME = "x-ipab-embed-token" as const;

export type EmbedAttachMode = "attach" | "ephemeral_spawn";
export type EmbedUiKind = "mcp-app" | "web-app" | "none";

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

export class EmbedSessionError extends HostError {
  constructor(
    code: EmbedErrorCode | "SESSION_NOT_FOUND" | "VALIDATION_ERROR",
    message: string,
    details?: Record<string, unknown>,
    exitCode = 1,
  ) {
    super(message, exitCode, code, "execution", details);
    this.name = "EmbedSessionError";
  }
}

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
  readonly status: SessionStatus;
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

export interface EmbedLimitsConfig {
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

export const DEFAULT_EMBED_AUTO_HEIGHT_SIZING: EmbedAutoHeightSizingPolicy =
  Object.freeze({
    mode: "auto-height",
    width: Object.freeze({ kind: "fill" }),
    minHeight: 120,
    maxHeight: 4_096,
    initialHeight: 320,
  });

export const DEFAULT_EMBED_CONTROL_PARAMS: EmbedControlParams = Object.freeze({
  sizing: DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  displayMode: "inline",
  theme: "system",
  readOnly: false,
});

export type EmbedDetachDirtyPolicy = "keep-detached" | "save" | "discard";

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
  | { readonly kind: "kept-dirty-detached" };

export interface EmbedDetachResult {
  readonly embedId: string;
  readonly childSessionId: string;
  readonly outcome: EmbedDetachOutcome;
}

export interface EmbedJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface EmbedJsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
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
      readonly status: SessionStatus;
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
  readonly snapshot: SessionBrowserSnapshot;
  readonly events: readonly EmbedControlEvent[];
}

export type EmbedSurfaceTokenState =
  | { readonly kind: "none" }
  | {
      readonly kind: "scoped-token";
      readonly tokenHash: string;
      readonly expiresAtMs: number;
    };

export interface EmbedAttachment {
  readonly embedId: string;
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly attachMode: EmbedAttachMode;
  readonly viewUri: string | null;
  readonly readOnly: boolean;
  readonly createdAt: string;
  lastActivityAt: number;
  surfaceToken: EmbedSurfaceTokenState;
}

export type EphemeralSessionLifecycle =
  | {
      readonly kind: "managed";
    }
  | {
      readonly kind: "ephemeral-active";
      readonly ownerSessionId: string;
    }
  | {
      readonly kind: "ephemeral-grace-pending";
      readonly ownerSessionId: string;
      readonly timer: NodeJS.Timeout;
      readonly deadlineMs: number;
    };

export type EmbedShellParentMessage = {
  readonly protocol: typeof EMBED_SHELL_PROTOCOL;
  readonly type: "control";
  readonly embedId: string;
  readonly params: EmbedControlParamsInput;
};

export type EmbedShellChildMessage =
  | {
      readonly protocol: typeof EMBED_SHELL_PROTOCOL;
      readonly type: "ready";
      readonly embedId: string;
      readonly childSessionId: string;
      readonly viewUri: string;
    }
  | {
      readonly protocol: typeof EMBED_SHELL_PROTOCOL;
      readonly type: "size-changed";
      readonly embedId: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly protocol: typeof EMBED_SHELL_PROTOCOL;
      readonly type: "status-changed";
      readonly embedId: string;
      readonly snapshot: SessionBrowserSnapshot;
    }
  | {
      readonly protocol: typeof EMBED_SHELL_PROTOCOL;
      readonly type: "error";
      readonly embedId: string;
      readonly code: EmbedErrorCode;
      readonly message: string;
    }
  | {
      readonly protocol: typeof EMBED_SHELL_PROTOCOL;
      readonly type: "closed";
      readonly embedId: string;
      readonly childSessionId: string;
      readonly status: SessionStatus;
      readonly reason: SessionStatusReason | null;
    };

export type EmbedCallerAccess =
  | { readonly kind: "privileged-console" }
  | {
      readonly kind: "scoped-app";
      readonly canReadTarget: (
        target: string,
        swarm: string | null,
      ) => Promise<boolean> | boolean;
    };

export type EmbedTokenVerificationResult =
  | { readonly ok: true; readonly attachment: EmbedAttachment }
  | {
      readonly ok: false;
      readonly code: "EMBED_REVOKED" | "EMBED_NESTING_FORBIDDEN";
      readonly message: string;
    };

export interface EmbedHostSessionRecord {
  readonly sessionId: string;
  readonly mode: "open" | "exec";
  readonly origin: "daemon" | "cli";
  readonly status: SessionStatus;
  readonly appCid: string | null;
  readonly webUrl: string | null;
  readonly readOnly: boolean;
  readonly supportsOpenSave: boolean;
  readonly dirty: boolean;
  readonly sdkDirty: boolean;
  readonly views: readonly AppViewSpec[];
  readonly allTools: readonly AppToolSpec[];
  readonly embeddedViewports: Map<string, EmbedAttachment>;
  readonly childEmbedIds: Set<string>;
  readonly ephemeralLifecycle: EphemeralSessionLifecycle;
  readonly embedDepth: number;
  readonly eventSeq: number;
}

export interface EmbedRegistryHost {
  getEmbedSessionRecord(sessionId: string): EmbedHostSessionRecord | null;
  getDaemonPort(): number | null;
  getBuiltinConsoleCid(): string | null;
  isConsoleSession(sessionId: string): boolean;
  hasActiveSessionClients(sessionId: string): boolean;
  effectiveEmbedDepth(sessionId: string): number;
  getSessionBrowserSnapshot(sessionId: string): SessionBrowserSnapshot | null;
  getSessionBrowserHostPath(sessionId: string): string | null;
  getPreferredViewUri(sessionId: string): string | null;
  resolveViewFramePath(sessionId: string, viewUri?: string): string | null;
  registerInlineAssetHtml(
    sessionId: string,
    viewUri: string,
    html: string,
  ): Promise<string>;
  ensureSessionReady(sessionId: string): Promise<void>;
  fetchViewHtml(
    sessionId: string,
    viewUri?: string,
  ): Promise<SessionFetchViewResult>;
  callTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    options?: { readonly caller?: "model" | "app" },
  ): Promise<{
    readonly result: CallToolResult;
    readonly isError?: boolean;
  }>;
  readSessionResource(
    sessionId: string,
    uri: string,
  ): Promise<ReadResourceResult>;
  inspectSession(sessionId: string): Promise<{
    readonly tools: readonly AppToolSpec[];
    readonly views: readonly AppViewSpec[];
  }>;
  subscribeSessionEvents(
    sessionId: string,
    listener: (event: SessionStateEvent) => void,
  ): () => void;
  activateSessionForEmbed(sessionId: string): Promise<void>;
  onEmbeddedViewportDetached(sessionId: string): Promise<void>;
  setSessionEphemeralLifecycle(
    sessionId: string,
    lifecycle: EphemeralSessionLifecycle,
  ): void;
  setSessionEmbedDepth(sessionId: string, depth: number): void;
  resolveOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
  ): Promise<ResolvedOpenTarget | null>;
  findReusableSessionForEmbed(reuseKey: string): string | null;
  getInFlightOpenForEmbed(reuseKey: string): {
    readonly promise: Promise<string>;
    readonly ownerSessionId: string | null;
  } | null;
  spawnOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    preResolved: ResolvedOpenTarget | null,
    parentSessionId: string,
    embedDepth: number,
  ): Promise<string>;
  closeSessionForEmbed(
    sessionId: string,
    reason: "embed_parent_cleanup",
  ): Promise<void>;
  persistSessionState(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertPositiveFinite(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `${label} must be a positive finite number.`,
      { label, value },
      2,
    );
  }
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `${label} must be a non-negative integer.`,
      { label, value },
      2,
    );
  }
  return value;
}

function assertPositiveInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `${label} must be a positive integer.`,
      { label, value },
      2,
    );
  }
  return value;
}

function resolveWidthPolicy(width?: EmbedWidthPolicy): EmbedWidthPolicy {
  if (width === undefined || width.kind === "fill") {
    return { kind: "fill" };
  }
  const px = assertPositiveFinite(width.px, "sizing.width.px");
  return { kind: "fixed", px };
}

export function normalizeEmbedSessionOpenRequest(
  request: EmbedSessionOpenRequest,
): EmbedSessionOpenSpec {
  const raw: unknown = request;
  if (!isRecord(raw)) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      "Embed session open request must be an object.",
      undefined,
      2,
    );
  }
  if (raw.kind === "session") {
    if (
      typeof raw.sessionId !== "string" ||
      raw.sessionId.trim().length === 0
    ) {
      throw new EmbedSessionError(
        "VALIDATION_ERROR",
        "Embed attach request requires a non-empty sessionId.",
        undefined,
        2,
      );
    }
    const viewUri =
      typeof raw.viewUri === "string" && raw.viewUri.trim().length > 0
        ? raw.viewUri.trim()
        : null;
    return {
      kind: "session",
      sessionId: raw.sessionId.trim(),
      viewUri,
      readOnly: raw.readOnly === true,
    };
  }
  if (raw.kind === "target") {
    if (typeof raw.target !== "string" || raw.target.trim().length === 0) {
      throw new EmbedSessionError(
        "VALIDATION_ERROR",
        "Embed target request requires a non-empty target.",
        undefined,
        2,
      );
    }
    const swarm =
      typeof raw.swarm === "string" && raw.swarm.trim().length > 0
        ? raw.swarm.trim()
        : null;
    const appCid =
      typeof raw.appCid === "string" && raw.appCid.trim().length > 0
        ? raw.appCid.trim()
        : null;
    const viewUri =
      typeof raw.viewUri === "string" && raw.viewUri.trim().length > 0
        ? raw.viewUri.trim()
        : null;
    return {
      kind: "target",
      target: raw.target.trim(),
      swarm,
      appCid,
      newSession: raw.newSession === true,
      viewUri,
      readOnly: raw.readOnly === true,
    };
  }
  throw new EmbedSessionError(
    "VALIDATION_ERROR",
    'Embed session open request requires kind "session" or "target".',
    undefined,
    2,
  );
}

export function resolveEmbedSizingPolicy(
  input?: EmbedSizingPolicyInput,
): EmbedSizingPolicy {
  if (input === undefined) {
    return {
      mode: "auto-height",
      width: { kind: "fill" },
      minHeight: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.minHeight,
      maxHeight: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.maxHeight,
      initialHeight: DEFAULT_EMBED_AUTO_HEIGHT_SIZING.initialHeight,
    };
  }
  if (input.mode === "fixed") {
    const height = assertPositiveFinite(input.height, "sizing.height");
    return {
      mode: "fixed",
      width: resolveWidthPolicy(input.width),
      height,
    };
  }
  const minHeight = assertPositiveFinite(
    input.minHeight ?? DEFAULT_EMBED_AUTO_HEIGHT_SIZING.minHeight,
    "sizing.minHeight",
  );
  const rawMaxHeight = assertPositiveFinite(
    input.maxHeight ?? DEFAULT_EMBED_AUTO_HEIGHT_SIZING.maxHeight,
    "sizing.maxHeight",
  );
  const maxHeight = Math.min(
    rawMaxHeight,
    DEFAULT_EMBED_LIMITS_CONFIG.maxAutoHeightPx,
  );
  if (minHeight > maxHeight) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `sizing.minHeight (${String(minHeight)}) cannot exceed sizing.maxHeight (${String(maxHeight)}).`,
      { minHeight, maxHeight },
      2,
    );
  }
  const rawInitial = assertPositiveFinite(
    input.initialHeight ?? DEFAULT_EMBED_AUTO_HEIGHT_SIZING.initialHeight,
    "sizing.initialHeight",
  );
  const initialHeight = Math.min(Math.max(rawInitial, minHeight), maxHeight);
  return {
    mode: "auto-height",
    width: resolveWidthPolicy(input.width),
    minHeight,
    maxHeight,
    initialHeight,
  };
}

const ALLOWED_DISPLAY_MODES = new Set<string>(["inline", "pip", "fullscreen"]);
const ALLOWED_THEMES = new Set<string>(["light", "dark", "system"]);
const ALLOWED_DIRTY_POLICIES = new Set<string>([
  "keep-detached",
  "save",
  "discard",
]);

export function resolveEmbedControlParams(
  input?: EmbedControlParamsInput,
): EmbedControlParams {
  const displayMode: unknown =
    input?.displayMode ?? DEFAULT_EMBED_CONTROL_PARAMS.displayMode;
  if (
    typeof displayMode !== "string" ||
    !ALLOWED_DISPLAY_MODES.has(displayMode)
  ) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `Invalid embed displayMode "${String(displayMode)}".`,
      undefined,
      2,
    );
  }
  const theme: unknown = input?.theme ?? DEFAULT_EMBED_CONTROL_PARAMS.theme;
  if (typeof theme !== "string" || !ALLOWED_THEMES.has(theme)) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `Invalid embed theme "${String(theme)}".`,
      undefined,
      2,
    );
  }
  return {
    sizing: resolveEmbedSizingPolicy(input?.sizing),
    displayMode: displayMode as EmbedDisplayMode,
    theme: theme as EmbedTheme,
    readOnly: input?.readOnly ?? DEFAULT_EMBED_CONTROL_PARAMS.readOnly,
  };
}

export function resolveEmbedLimitsConfig(
  input?: Partial<EmbedLimitsConfig>,
): EmbedLimitsConfig {
  return {
    maxEmbedDepth: assertNonNegativeInteger(
      input?.maxEmbedDepth ?? DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedDepth,
      "limits.maxEmbedDepth",
    ),
    maxEmbedsPerParent: assertPositiveInteger(
      input?.maxEmbedsPerParent ??
        DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedsPerParent,
      "limits.maxEmbedsPerParent",
    ),
    ephemeralCleanupGraceMs: assertNonNegativeInteger(
      input?.ephemeralCleanupGraceMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.ephemeralCleanupGraceMs,
      "limits.ephemeralCleanupGraceMs",
    ),
    httpMountTimeoutMs: assertPositiveInteger(
      input?.httpMountTimeoutMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.httpMountTimeoutMs,
      "limits.httpMountTimeoutMs",
    ),
    initHandshakeTimeoutMs: assertPositiveInteger(
      input?.initHandshakeTimeoutMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.initHandshakeTimeoutMs,
      "limits.initHandshakeTimeoutMs",
    ),
    eventPollTimeoutMs: assertNonNegativeInteger(
      input?.eventPollTimeoutMs ??
        DEFAULT_EMBED_LIMITS_CONFIG.eventPollTimeoutMs,
      "limits.eventPollTimeoutMs",
    ),
    maxDiscreteEventsPerEmbed: assertPositiveInteger(
      input?.maxDiscreteEventsPerEmbed ??
        DEFAULT_EMBED_LIMITS_CONFIG.maxDiscreteEventsPerEmbed,
      "limits.maxDiscreteEventsPerEmbed",
    ),
    surfaceTokenTtlMs: assertPositiveInteger(
      input?.surfaceTokenTtlMs ?? DEFAULT_EMBED_LIMITS_CONFIG.surfaceTokenTtlMs,
      "limits.surfaceTokenTtlMs",
    ),
    maxAutoHeightPx: assertPositiveInteger(
      input?.maxAutoHeightPx ?? DEFAULT_EMBED_LIMITS_CONFIG.maxAutoHeightPx,
      "limits.maxAutoHeightPx",
    ),
  };
}

export function resolveEmbedDetachRequest(
  request: EmbedDetachRequest,
  limits: EmbedLimitsConfig,
): EmbedDetachSpec {
  if (
    !isRecord(request) ||
    typeof request.embedId !== "string" ||
    request.embedId.trim().length === 0
  ) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      "Embed detach request requires a non-empty embedId.",
      undefined,
      2,
    );
  }
  const dirtyPolicy: unknown = request.dirtyPolicy ?? "keep-detached";
  if (
    typeof dirtyPolicy !== "string" ||
    !ALLOWED_DIRTY_POLICIES.has(dirtyPolicy)
  ) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `Invalid embed dirtyPolicy "${String(dirtyPolicy)}".`,
      undefined,
      2,
    );
  }
  const graceMs = assertNonNegativeInteger(
    request.graceMs ?? limits.ephemeralCleanupGraceMs,
    "detach.graceMs",
  );
  return {
    embedId: request.embedId.trim(),
    dirtyPolicy: dirtyPolicy as EmbedDetachDirtyPolicy,
    graceMs,
  };
}

export function resolveEmbedEventsRequest(
  request: EmbedEventsRequest,
  limits: EmbedLimitsConfig,
): EmbedEventsSpec {
  if (
    !isRecord(request) ||
    typeof request.embedId !== "string" ||
    request.embedId.trim().length === 0
  ) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      "Embed events request requires a non-empty embedId.",
      undefined,
      2,
    );
  }
  const afterSeq = assertNonNegativeInteger(
    request.afterSeq ?? 0,
    "events.afterSeq",
  );
  const timeoutMs = assertNonNegativeInteger(
    request.timeoutMs ?? limits.eventPollTimeoutMs,
    "events.timeoutMs",
  );
  return {
    embedId: request.embedId.trim(),
    afterSeq,
    timeoutMs,
  };
}

function hashEmbedToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizeAppRef(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === BUILTIN_CONSOLE_URI) return BUILTIN_CONSOLE_URI;
  try {
    return CID.parse(trimmed).toV1().toString();
  } catch {
    return trimmed;
  }
}

function isAvailableStatus(status: SessionStatus): boolean {
  return status === "active" || status === "detached";
}

function isMutatingSaveToolName(toolName: string): boolean {
  return (
    toolName === "open_save" ||
    toolName === "save" ||
    toolName === "finish" ||
    toolName === "restore_draft" ||
    toolName === "discard_draft"
  );
}

function mapErrorToJsonRpc(error: unknown): EmbedJsonRpcError {
  if (error instanceof HostError) {
    let code = -32603;
    if (error.code === "TOOL_NOT_FOUND") {
      code = -32601;
    } else if (
      error.code === "INVALID_ARGUMENTS" ||
      error.code === "VALIDATION_ERROR"
    ) {
      code = -32602;
    } else if (
      error.code === "RESOURCE_NOT_FOUND" ||
      error.code === "VIEW_NOT_FOUND"
    ) {
      code = -32002;
    } else if (error.code === "EMBED_READ_ONLY") {
      code = -32003;
    } else if (
      error.code === "SESSION_NOT_CALLABLE" ||
      error.code === "SESSION_CLOSED" ||
      error.code === "SESSION_NOT_FOUND" ||
      error.code === "EMBED_REVOKED" ||
      error.code === "EMBED_FORBIDDEN" ||
      error.code === "EMBED_NESTING_FORBIDDEN"
    ) {
      code = -32000;
    }
    return {
      code,
      message: error.message,
      data: {
        errorCode: error.code,
        ...(error.details ?? {}),
      },
    };
  }
  return {
    code: -32603,
    message: error instanceof Error ? error.message : String(error),
  };
}

interface AttachmentRuntimeState {
  readonly attachment: EmbedAttachment;
  readonly events: EmbedControlEvent[];
  lastViewUrisKey: string;
  lastDeliveredSeq: number;
  unsubscribe: (() => void) | null;
  activePollAbort: AbortController | null;
  readonly sseClosers: Set<(reason: string) => void>;
  readonly pollWaiters: Set<() => void>;
}

export class EmbedSessionManager {
  readonly limits: EmbedLimitsConfig;
  private readonly host: EmbedRegistryHost;
  private readonly runtimes = new Map<string, AttachmentRuntimeState>();
  private readonly cachedModelContext = new Map<
    string,
    Record<string, unknown>
  >();

  constructor(host: EmbedRegistryHost, limits?: Partial<EmbedLimitsConfig>) {
    this.host = host;
    this.limits = resolveEmbedLimitsConfig(limits);
  }

  getAttachment(embedId: string): EmbedAttachment | undefined {
    return this.runtimes.get(embedId)?.attachment;
  }

  getActiveAttachmentCount(): number {
    return this.runtimes.size;
  }

  private buildOriginUrl(path: string): string {
    const port = this.host.getDaemonPort();
    if (port && port > 0) {
      return `http://127.0.0.1:${String(port)}${path}`;
    }
    return path;
  }

  private isConsoleRef(appRef: string | null | undefined): boolean {
    const normalized = normalizeAppRef(appRef);
    if (!normalized) return false;
    if (normalized === BUILTIN_CONSOLE_URI) return true;
    const builtinConsoleCid = normalizeAppRef(this.host.getBuiltinConsoleCid());
    return builtinConsoleCid !== null && normalized === builtinConsoleCid;
  }

  private isConsoleSessionRecord(session: EmbedHostSessionRecord): boolean {
    return (
      this.host.isConsoleSession(session.sessionId) ||
      this.isConsoleRef(session.appCid)
    );
  }

  private collectAncestors(sessionId: string): Set<string> {
    const ancestors = new Set<string>();
    const queue: string[] = [sessionId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const rec = this.host.getEmbedSessionRecord(current);
      if (!rec) continue;
      for (const att of rec.embeddedViewports.values()) {
        if (!ancestors.has(att.parentSessionId)) {
          ancestors.add(att.parentSessionId);
          queue.push(att.parentSessionId);
        }
      }
    }
    return ancestors;
  }

  private computeSubtreeHeight(
    sessionId: string,
    visited: Set<string> = new Set(),
  ): number {
    if (visited.has(sessionId)) return 0;
    visited.add(sessionId);
    const rec = this.host.getEmbedSessionRecord(sessionId);
    if (!rec || rec.childEmbedIds.size === 0) return 0;
    let maxHeight = 0;
    for (const embedId of rec.childEmbedIds) {
      const att = this.runtimes.get(embedId)?.attachment;
      if (!att) continue;
      const childHeight =
        1 + this.computeSubtreeHeight(att.childSessionId, new Set(visited));
      if (childHeight > maxHeight) maxHeight = childHeight;
    }
    return maxHeight;
  }

  private assertParentCanEmbed(parent: EmbedHostSessionRecord): number {
    if (!isAvailableStatus(parent.status)) {
      throw new EmbedSessionError(
        "EMBED_SESSION_UNAVAILABLE",
        `Parent session "${parent.sessionId}" is in status "${parent.status}" and cannot host embedded sessions.`,
        { sessionId: parent.sessionId, status: parent.status },
      );
    }
    if (parent.childEmbedIds.size >= this.limits.maxEmbedsPerParent) {
      throw new EmbedSessionError(
        "EMBED_QUOTA_EXCEEDED",
        `Parent session "${parent.sessionId}" reached the maximum concurrent embedded sessions (${String(this.limits.maxEmbedsPerParent)}).`,
        {
          parentSessionId: parent.sessionId,
          maxEmbedsPerParent: this.limits.maxEmbedsPerParent,
          activeEmbeds: parent.childEmbedIds.size,
        },
      );
    }
    const parentDepth = this.host.effectiveEmbedDepth(parent.sessionId);
    if (parentDepth >= this.limits.maxEmbedDepth) {
      throw new EmbedSessionError(
        "EMBED_MAX_DEPTH_EXCEEDED",
        `Parent session "${parent.sessionId}" at embed depth ${String(parentDepth)} cannot embed further (maxEmbedDepth=${String(this.limits.maxEmbedDepth)}).`,
        {
          parentSessionId: parent.sessionId,
          parentDepth,
          maxEmbedDepth: this.limits.maxEmbedDepth,
        },
      );
    }
    return parentDepth;
  }

  private validateAttachGraph(
    parent: EmbedHostSessionRecord,
    child: EmbedHostSessionRecord,
  ): void {
    // 1. Direct self-embed
    if (parent.sessionId === child.sessionId) {
      throw new EmbedSessionError(
        "EMBED_CYCLE_DETECTED",
        `Session "${parent.sessionId}" cannot embed itself.`,
        {
          parentSessionId: parent.sessionId,
          childSessionId: child.sessionId,
        },
      );
    }

    // 2. Built-in Console self-app recursion
    if (
      this.isConsoleSessionRecord(parent) &&
      (this.isConsoleSessionRecord(child) ||
        (parent.appCid !== null &&
          child.appCid !== null &&
          normalizeAppRef(parent.appCid) === normalizeAppRef(child.appCid)))
    ) {
      throw new EmbedSessionError(
        "EMBED_SELF_APP_FORBIDDEN",
        "Built-in System Console cannot embed another System Console instance.",
        {
          parentSessionId: parent.sessionId,
          childSessionId: child.sessionId,
        },
      );
    }

    // 3. Ancestor cycle detection (indirect loop)
    const ancestors = this.collectAncestors(parent.sessionId);
    if (ancestors.has(child.sessionId)) {
      throw new EmbedSessionError(
        "EMBED_CYCLE_DETECTED",
        `Embedding session "${child.sessionId}" from "${parent.sessionId}" would create a cycle.`,
        {
          parentSessionId: parent.sessionId,
          childSessionId: child.sessionId,
        },
      );
    }

    // 4. Parent depth & child subtree height
    const parentDepth = this.host.effectiveEmbedDepth(parent.sessionId);
    if (parentDepth >= this.limits.maxEmbedDepth) {
      throw new EmbedSessionError(
        "EMBED_MAX_DEPTH_EXCEEDED",
        `Parent session "${parent.sessionId}" at embed depth ${String(parentDepth)} exceeds maxEmbedDepth=${String(this.limits.maxEmbedDepth)}.`,
        {
          parentSessionId: parent.sessionId,
          parentDepth,
          maxEmbedDepth: this.limits.maxEmbedDepth,
        },
      );
    }
    const subtreeHeight = this.computeSubtreeHeight(child.sessionId);
    if (parentDepth + 1 + subtreeHeight > this.limits.maxEmbedDepth) {
      throw new EmbedSessionError(
        "EMBED_MAX_DEPTH_EXCEEDED",
        `Embedding session "${child.sessionId}" (subtree height ${String(subtreeHeight)}) from depth ${String(parentDepth)} exceeds maxEmbedDepth=${String(this.limits.maxEmbedDepth)}.`,
        {
          parentSessionId: parent.sessionId,
          childSessionId: child.sessionId,
          parentDepth,
          subtreeHeight,
          maxEmbedDepth: this.limits.maxEmbedDepth,
        },
      );
    }
  }

  private validateLiveInvariants(att: EmbedAttachment): boolean {
    const parent = this.host.getEmbedSessionRecord(att.parentSessionId);
    const child = this.host.getEmbedSessionRecord(att.childSessionId);
    if (!parent || !child) return false;
    if (parent.sessionId === child.sessionId) return false;
    if (
      this.isConsoleSessionRecord(parent) &&
      this.isConsoleSessionRecord(child)
    ) {
      return false;
    }
    const childDepth = this.host.effectiveEmbedDepth(child.sessionId);
    if (childDepth > this.limits.maxEmbedDepth) return false;
    const subtreeHeight = this.computeSubtreeHeight(child.sessionId);
    if (childDepth + subtreeHeight > this.limits.maxEmbedDepth) return false;
    // Check that child is not also an ancestor of parent (cycle)
    const ancestors = this.collectAncestors(parent.sessionId);
    if (ancestors.has(child.sessionId)) return false;
    return true;
  }

  private pushDiscreteEvent(
    runtime: AttachmentRuntimeState,
    event: EmbedControlEvent,
  ): void {
    runtime.events.push(event);
    const excess =
      runtime.events.length - this.limits.maxDiscreteEventsPerEmbed;
    if (excess > 0) {
      runtime.events.splice(0, excess);
    }
    for (const wake of [...runtime.pollWaiters]) {
      wake();
    }
  }

  private registerAttachment(params: {
    readonly parent: EmbedHostSessionRecord;
    readonly child: EmbedHostSessionRecord;
    readonly attachMode: EmbedAttachMode;
    readonly viewUri: string | null;
    readonly readOnly: boolean;
    readonly issueSurfaceToken: boolean;
  }): {
    readonly attachment: EmbedAttachment;
    readonly rawToken: string | null;
  } {
    const embedId = `emb_${randomBytes(16).toString("hex")}`;
    const nowMs = Date.now();
    let rawToken: string | null = null;
    let surfaceToken: EmbedSurfaceTokenState = { kind: "none" };
    if (params.issueSurfaceToken) {
      rawToken = randomBytes(32).toString("base64url");
      surfaceToken = {
        kind: "scoped-token",
        tokenHash: hashEmbedToken(rawToken),
        expiresAtMs: nowMs + this.limits.surfaceTokenTtlMs,
      };
    }

    const attachment: EmbedAttachment = {
      embedId,
      parentSessionId: params.parent.sessionId,
      childSessionId: params.child.sessionId,
      attachMode: params.attachMode,
      viewUri: params.viewUri,
      readOnly: params.readOnly,
      createdAt: new Date(nowMs).toISOString(),
      lastActivityAt: nowMs,
      surfaceToken,
    };

    params.child.embeddedViewports.set(embedId, attachment);
    params.parent.childEmbedIds.add(embedId);
    this.host.setSessionEmbedDepth(
      params.child.sessionId,
      this.host.effectiveEmbedDepth(params.child.sessionId),
    );

    const runtime: AttachmentRuntimeState = {
      attachment,
      events: [],
      lastViewUrisKey: params.child.views.map((v) => v.uri).join("\0"),
      lastDeliveredSeq: params.child.eventSeq,
      unsubscribe: null,
      activePollAbort: null,
      sseClosers: new Set(),
      pollWaiters: new Set(),
    };
    this.runtimes.set(embedId, runtime);

    runtime.unsubscribe = this.host.subscribeSessionEvents(
      params.child.sessionId,
      (ev) => {
        this.pushDiscreteEvent(runtime, {
          kind: "session-state",
          seq: ev.eventSeq,
          status: ev.status,
        });
        const freshChild = this.host.getEmbedSessionRecord(
          params.child.sessionId,
        );
        if (freshChild) {
          const nextKey = freshChild.views.map((v) => v.uri).join("\0");
          if (nextKey !== runtime.lastViewUrisKey) {
            runtime.lastViewUrisKey = nextKey;
            this.pushDiscreteEvent(runtime, {
              kind: "views-changed",
              seq: ev.eventSeq,
              viewUris: freshChild.views.map((v) => v.uri),
            });
          }
        }
      },
    );

    return { attachment, rawToken };
  }

  private validateAndRegisterAttachment(params: {
    readonly parentSessionId: string;
    readonly childSessionId: string;
    readonly attachMode: EmbedAttachMode;
    readonly viewUri: string | null;
    readonly readOnly: boolean;
    readonly issueSurfaceToken: boolean;
  }): {
    readonly attachment: EmbedAttachment;
    readonly rawToken: string | null;
    readonly child: EmbedHostSessionRecord;
  } {
    const freshParent = this.host.getEmbedSessionRecord(params.parentSessionId);
    if (!freshParent) {
      throw new EmbedSessionError(
        "SESSION_NOT_FOUND",
        `Parent session "${params.parentSessionId}" not found.`,
        { sessionId: params.parentSessionId },
      );
    }
    if (!isAvailableStatus(freshParent.status)) {
      throw new EmbedSessionError(
        "EMBED_SESSION_UNAVAILABLE",
        `Parent session "${freshParent.sessionId}" is in status "${freshParent.status}" and cannot host embedded sessions.`,
        { sessionId: freshParent.sessionId, status: freshParent.status },
      );
    }

    const freshChild = this.host.getEmbedSessionRecord(params.childSessionId);
    if (!freshChild || !isAvailableStatus(freshChild.status)) {
      throw new EmbedSessionError(
        "EMBED_SESSION_UNAVAILABLE",
        `Target session "${params.childSessionId}" is unavailable.`,
        {
          sessionId: params.childSessionId,
          ...(freshChild ? { status: freshChild.status } : {}),
        },
      );
    }

    // Re-validate graph & parent invariants synchronously with ZERO await before registration.
    this.validateAttachGraph(freshParent, freshChild);
    this.assertParentCanEmbed(freshParent);

    const { attachment, rawToken } = this.registerAttachment({
      parent: freshParent,
      child: freshChild,
      attachMode: params.attachMode,
      viewUri: params.viewUri,
      readOnly: params.readOnly,
      issueSurfaceToken: params.issueSurfaceToken,
    });
    return { attachment, rawToken, child: freshChild };
  }

  private async activateRegisteredAttachment(
    embedId: string,
    childSessionId: string,
  ): Promise<void> {
    try {
      await this.host.activateSessionForEmbed(childSessionId);
    } catch (cause) {
      const runtime = this.runtimes.get(embedId);
      if (runtime) {
        this.revokeRuntime(runtime, "activation_failed");
      }
      throw cause;
    }
  }

  private async finalizeHandleForChild(params: {
    readonly parent: EmbedHostSessionRecord;
    readonly child: EmbedHostSessionRecord;
    readonly attachMode: EmbedAttachMode;
    readonly requestedViewUri: string | null;
    readonly readOnly: boolean;
  }): Promise<EmbedSessionHandle> {
    const { parent, child, attachMode, requestedViewUri, readOnly } = params;

    await this.host.ensureSessionReady(child.sessionId);
    const freshChild = this.host.getEmbedSessionRecord(child.sessionId);
    if (!freshChild || !isAvailableStatus(freshChild.status)) {
      throw new EmbedSessionError(
        "EMBED_SESSION_UNAVAILABLE",
        `Target session "${child.sessionId}" is unavailable.`,
        { sessionId: child.sessionId },
      );
    }

    // Classify UI kind deterministically
    const hasMcpViews = freshChild.views.length > 0;
    const childWebUrl = freshChild.webUrl;
    const hasWebUrl = typeof childWebUrl === "string" && childWebUrl.length > 0;

    if (!hasMcpViews && !hasWebUrl) {
      if (attachMode === "ephemeral_spawn") {
        await this.host
          .closeSessionForEmbed(freshChild.sessionId, "embed_parent_cleanup")
          .catch(() => {});
        throw new EmbedSessionError(
          "EMBED_NO_UI",
          `Spawned session "${freshChild.sessionId}" has no visual UI views.`,
          { sessionId: freshChild.sessionId },
        );
      }
      if (requestedViewUri !== null) {
        throw new EmbedSessionError(
          "EMBED_NO_UI",
          `Session "${freshChild.sessionId}" has no visual UI views (requested "${requestedViewUri}").`,
          { sessionId: freshChild.sessionId, viewUri: requestedViewUri },
        );
      }
      const { attachment, child: registeredChild } =
        this.validateAndRegisterAttachment({
          parentSessionId: parent.sessionId,
          childSessionId: freshChild.sessionId,
          attachMode,
          viewUri: null,
          readOnly,
          issueSurfaceToken: false,
        });
      await this.activateRegisteredAttachment(
        attachment.embedId,
        registeredChild.sessionId,
      );
      return {
        embedId: attachment.embedId,
        childSessionId: registeredChild.sessionId,
        attachMode,
        status: registeredChild.status,
        readOnly,
        uiKind: "none",
      };
    }

    if (
      !hasMcpViews &&
      typeof childWebUrl === "string" &&
      childWebUrl.length > 0
    ) {
      const { attachment, child: registeredChild } =
        this.validateAndRegisterAttachment({
          parentSessionId: parent.sessionId,
          childSessionId: freshChild.sessionId,
          attachMode,
          viewUri: null,
          readOnly,
          issueSurfaceToken: false,
        });
      await this.activateRegisteredAttachment(
        attachment.embedId,
        registeredChild.sessionId,
      );
      return {
        embedId: attachment.embedId,
        childSessionId: registeredChild.sessionId,
        attachMode,
        status: registeredChild.status,
        readOnly,
        uiKind: "web-app",
        webUrl: childWebUrl,
      };
    }

    // Standard MCP App (views.length > 0)
    const selectedViewUri =
      requestedViewUri ??
      this.host.getPreferredViewUri(freshChild.sessionId) ??
      freshChild.views[0]!.uri;

    if (
      requestedViewUri !== null &&
      !freshChild.views.some((v) => v.uri === requestedViewUri)
    ) {
      throw new EmbedSessionError(
        "EMBED_NO_UI",
        `View "${requestedViewUri}" was not found on session "${freshChild.sessionId}".`,
        { sessionId: freshChild.sessionId, viewUri: requestedViewUri },
      );
    }

    let prefersBorder = false;
    let framePath = this.host.resolveViewFramePath(
      freshChild.sessionId,
      selectedViewUri,
    );

    if (framePath === null) {
      const fetched = await this.host.fetchViewHtml(
        freshChild.sessionId,
        selectedViewUri,
      );
      if (
        isRecord(fetched.meta) &&
        isRecord(fetched.meta.ui) &&
        typeof fetched.meta.ui.prefersBorder === "boolean"
      ) {
        prefersBorder = fetched.meta.ui.prefersBorder;
      }
      framePath = this.host.resolveViewFramePath(
        freshChild.sessionId,
        selectedViewUri,
      );
      if (framePath === null) {
        await this.host.registerInlineAssetHtml(
          freshChild.sessionId,
          selectedViewUri,
          fetched.html,
        );
        framePath = this.host.resolveViewFramePath(
          freshChild.sessionId,
          selectedViewUri,
        );
      }
    } else {
      // Read view metadata once if available to populate prefersBorder accurately without blocking inline fallback.
      try {
        const fetched = await this.host.fetchViewHtml(
          freshChild.sessionId,
          selectedViewUri,
        );
        if (
          isRecord(fetched.meta) &&
          isRecord(fetched.meta.ui) &&
          typeof fetched.meta.ui.prefersBorder === "boolean"
        ) {
          prefersBorder = fetched.meta.ui.prefersBorder;
        }
      } catch {
        // Static asset bundle is already resolved; keep default prefersBorder = false.
      }
    }

    if (framePath === null) {
      throw new EmbedSessionError(
        "EMBED_NO_UI",
        `Unable to resolve static HTTP frame URL for view "${selectedViewUri}" on session "${freshChild.sessionId}".`,
        { sessionId: freshChild.sessionId, viewUri: selectedViewUri },
      );
    }

    const {
      attachment,
      rawToken,
      child: registeredChild,
    } = this.validateAndRegisterAttachment({
      parentSessionId: parent.sessionId,
      childSessionId: freshChild.sessionId,
      attachMode,
      viewUri: selectedViewUri,
      readOnly,
      issueSurfaceToken: true,
    });
    await this.activateRegisteredAttachment(
      attachment.embedId,
      registeredChild.sessionId,
    );

    const frameUrl = this.buildOriginUrl(framePath);
    const embedShellPath = `/ui/sessions/${encodeURIComponent(registeredChild.sessionId)}/embed?embedToken=${encodeURIComponent(rawToken ?? "")}`;
    const embedShellUrl = this.buildOriginUrl(embedShellPath);
    const browserHostPath = this.host.getSessionBrowserHostPath(
      registeredChild.sessionId,
    );
    const webUrl =
      registeredChild.webUrl ??
      this.buildOriginUrl(
        browserHostPath ??
          `/ui/sessions/${encodeURIComponent(registeredChild.sessionId)}`,
      );

    const finalChild =
      this.host.getEmbedSessionRecord(registeredChild.sessionId) ??
      registeredChild;

    return {
      embedId: attachment.embedId,
      childSessionId: finalChild.sessionId,
      attachMode,
      status: finalChild.status,
      readOnly,
      uiKind: "mcp-app",
      viewUri: selectedViewUri,
      frameUrl,
      embedShellUrl,
      webUrl,
      prefersBorder,
    };
  }

  private reconcileLifecycleOnAttach(
    parentSessionId: string,
    child: EmbedHostSessionRecord,
  ): void {
    const lc = child.ephemeralLifecycle;
    if (lc.kind === "ephemeral-grace-pending") {
      clearTimeout(lc.timer);
      if (lc.ownerSessionId === parentSessionId) {
        this.host.setSessionEphemeralLifecycle(child.sessionId, {
          kind: "ephemeral-active",
          ownerSessionId: parentSessionId,
        });
      } else {
        this.host.setSessionEphemeralLifecycle(child.sessionId, {
          kind: "managed",
        });
      }
    } else if (
      lc.kind === "ephemeral-active" &&
      lc.ownerSessionId !== parentSessionId
    ) {
      this.host.setSessionEphemeralLifecycle(child.sessionId, {
        kind: "managed",
      });
    }
  }

  async openEmbed(
    parentSessionId: string,
    request: EmbedSessionOpenRequest,
    callerAccess: EmbedCallerAccess,
  ): Promise<EmbedSessionHandle> {
    const spec = normalizeEmbedSessionOpenRequest(request);
    const parent = this.host.getEmbedSessionRecord(parentSessionId);
    if (!parent) {
      throw new EmbedSessionError(
        "SESSION_NOT_FOUND",
        `Parent session "${parentSessionId}" not found.`,
        { sessionId: parentSessionId },
      );
    }

    if (spec.kind === "session") {
      if (callerAccess.kind !== "privileged-console") {
        throw new EmbedSessionError(
          "EMBED_FORBIDDEN",
          'Attaching by sessionId requires privileged "embed-session" permission.',
          { parentSessionId, sessionId: spec.sessionId },
        );
      }

      const child = this.host.getEmbedSessionRecord(spec.sessionId);
      if (!child) {
        throw new EmbedSessionError(
          "SESSION_NOT_FOUND",
          `Session "${spec.sessionId}" not found.`,
          { sessionId: spec.sessionId },
        );
      }
      if (!isAvailableStatus(child.status)) {
        throw new EmbedSessionError(
          "EMBED_SESSION_UNAVAILABLE",
          `Session "${spec.sessionId}" is in status "${child.status}" and cannot be embedded.`,
          { sessionId: spec.sessionId, status: child.status },
        );
      }

      // Check graph invariants before quota so cycle/self-app errors are precise.
      this.validateAttachGraph(parent, child);
      this.assertParentCanEmbed(parent);

      this.reconcileLifecycleOnAttach(parentSessionId, child);
      return await this.finalizeHandleForChild({
        parent,
        child,
        attachMode: "attach",
        requestedViewUri: spec.viewUri,
        readOnly: spec.readOnly,
      });
    }

    // kind === "target"
    if (callerAccess.kind === "scoped-app") {
      const allowed = await callerAccess.canReadTarget(spec.target, spec.swarm);
      if (!allowed) {
        throw new EmbedSessionError(
          "EMBED_FORBIDDEN",
          `Caller session "${parentSessionId}" is not authorized to read target "${spec.target}".`,
          { parentSessionId, target: spec.target, swarm: spec.swarm },
        );
      }
    }

    const parentBeforeResolve =
      this.host.getEmbedSessionRecord(parentSessionId);
    if (!parentBeforeResolve) {
      throw new EmbedSessionError(
        "SESSION_NOT_FOUND",
        `Parent session "${parentSessionId}" not found.`,
        { sessionId: parentSessionId },
      );
    }

    // Pre-check Console self-app before target resolution/spawning
    if (
      this.isConsoleSessionRecord(parentBeforeResolve) &&
      (this.isConsoleRef(spec.target) || this.isConsoleRef(spec.appCid))
    ) {
      throw new EmbedSessionError(
        "EMBED_SELF_APP_FORBIDDEN",
        "Built-in System Console cannot embed another System Console instance.",
        {
          parentSessionId,
          target: spec.target,
          appCid: spec.appCid,
        },
      );
    }

    this.assertParentCanEmbed(parentBeforeResolve);

    // Pre-resolve target and TID default Open App binding
    const preResolved = await this.host.resolveOpenTargetForEmbed(spec);

    // Re-fetch parent after async target resolution
    const parentAfterResolve = this.host.getEmbedSessionRecord(parentSessionId);
    if (!parentAfterResolve) {
      throw new EmbedSessionError(
        "SESSION_NOT_FOUND",
        `Parent session "${parentSessionId}" not found.`,
        { sessionId: parentSessionId },
      );
    }
    const freshParentDepth = this.assertParentCanEmbed(parentAfterResolve);

    // Re-check Console self-app against resolved appCid
    if (
      this.isConsoleSessionRecord(parentAfterResolve) &&
      this.isConsoleRef(preResolved?.appCid ?? spec.appCid)
    ) {
      throw new EmbedSessionError(
        "EMBED_SELF_APP_FORBIDDEN",
        "Built-in System Console cannot embed another System Console instance.",
        {
          parentSessionId,
          appCid: preResolved?.appCid ?? spec.appCid,
        },
      );
    }

    const reuseKey = preResolved?.reuseKey ?? null;

    // Synchronous check for reusable session or in-flight open coalescing
    if (!spec.newSession && reuseKey !== null) {
      const existingId = this.host.findReusableSessionForEmbed(reuseKey);
      if (existingId !== null) {
        const existing = this.host.getEmbedSessionRecord(existingId);
        if (existing && isAvailableStatus(existing.status)) {
          this.validateAttachGraph(parentAfterResolve, existing);
          this.assertParentCanEmbed(parentAfterResolve);
          this.reconcileLifecycleOnAttach(parentSessionId, existing);
          return await this.finalizeHandleForChild({
            parent: parentAfterResolve,
            child: existing,
            attachMode: "attach",
            requestedViewUri: spec.viewUri,
            readOnly: spec.readOnly,
          });
        }
      }

      const inFlight = this.host.getInFlightOpenForEmbed(reuseKey);
      if (inFlight !== null) {
        const createdId = await inFlight.promise;
        const parentAfterWait =
          this.host.getEmbedSessionRecord(parentSessionId);
        if (!parentAfterWait) {
          throw new EmbedSessionError(
            "SESSION_NOT_FOUND",
            `Parent session "${parentSessionId}" not found.`,
            { sessionId: parentSessionId },
          );
        }
        const created = this.host.getEmbedSessionRecord(createdId);
        if (created && isAvailableStatus(created.status)) {
          this.validateAttachGraph(parentAfterWait, created);
          this.assertParentCanEmbed(parentAfterWait);
          if (inFlight.ownerSessionId !== parentSessionId) {
            this.host.setSessionEphemeralLifecycle(created.sessionId, {
              kind: "managed",
            });
          }
          return await this.finalizeHandleForChild({
            parent: parentAfterWait,
            child: created,
            attachMode: "attach",
            requestedViewUri: spec.viewUri,
            readOnly: spec.readOnly,
          });
        }
      }
    }

    // Spawn new ephemeral child session (registers inFlightOpenByKey synchronously before first await!)
    const spawnedId = await this.host.spawnOpenTargetForEmbed(
      spec,
      preResolved,
      parentSessionId,
      freshParentDepth + 1,
    );
    const spawned = this.host.getEmbedSessionRecord(spawnedId);
    if (!spawned) {
      throw new EmbedSessionError(
        "EMBED_SESSION_UNAVAILABLE",
        `Spawned session "${spawnedId}" disappeared before embedding.`,
        { sessionId: spawnedId },
      );
    }

    try {
      const freshParent = this.host.getEmbedSessionRecord(parentSessionId);
      if (!freshParent) {
        throw new EmbedSessionError(
          "SESSION_NOT_FOUND",
          `Parent session "${parentSessionId}" not found.`,
          { sessionId: parentSessionId },
        );
      }
      this.validateAttachGraph(freshParent, spawned);
      this.assertParentCanEmbed(freshParent);
      return await this.finalizeHandleForChild({
        parent: freshParent,
        child: spawned,
        attachMode: "ephemeral_spawn",
        requestedViewUri: spec.viewUri,
        readOnly: spec.readOnly,
      });
    } catch (cause) {
      // Ensure we never leak an unattached ephemeral child if finalization fails (e.g. quota race, closing parent, or invalid viewUri).
      const current = this.host.getEmbedSessionRecord(spawnedId);
      if (
        current &&
        isAvailableStatus(current.status) &&
        current.ephemeralLifecycle.kind !== "managed" &&
        current.ephemeralLifecycle.ownerSessionId === parentSessionId &&
        !this.host.hasActiveSessionClients(spawnedId)
      ) {
        await this.host
          .closeSessionForEmbed(spawnedId, "embed_parent_cleanup")
          .catch(() => {});
      }
      throw cause;
    }
  }

  private revokeRuntime(runtime: AttachmentRuntimeState, reason: string): void {
    const att = runtime.attachment;
    att.surfaceToken = { kind: "none" };
    this.runtimes.delete(att.embedId);

    runtime.unsubscribe?.();
    runtime.unsubscribe = null;

    const child = this.host.getEmbedSessionRecord(att.childSessionId);
    const maxBufferedSeq = runtime.events.reduce(
      (max, ev) => (ev.seq > max ? ev.seq : max),
      0,
    );
    const seq =
      Math.max(child?.eventSeq ?? 0, runtime.lastDeliveredSeq, maxBufferedSeq) +
      1;
    this.pushDiscreteEvent(runtime, {
      kind: "embed-revoked",
      seq,
      reason,
    });

    if (runtime.activePollAbort) {
      runtime.activePollAbort.abort();
      runtime.activePollAbort = null;
    }
    runtime.pollWaiters.clear();

    const closers = [...runtime.sseClosers];
    runtime.sseClosers.clear();
    for (const closeSse of closers) {
      try {
        closeSse(reason);
      } catch {
        // Ignore SSE closer errors.
      }
    }

    const parent = this.host.getEmbedSessionRecord(att.parentSessionId);
    parent?.childEmbedIds.delete(att.embedId);
    if (child) {
      child.embeddedViewports.delete(att.embedId);
      this.host.setSessionEmbedDepth(
        child.sessionId,
        this.host.effectiveEmbedDepth(child.sessionId),
      );
    }
  }

  private async executeEphemeralCleanup(
    childSessionId: string,
    ownerSessionId: string,
    dirtyPolicy: EmbedDetachDirtyPolicy,
  ): Promise<EmbedDetachOutcome> {
    const child = this.host.getEmbedSessionRecord(childSessionId);
    if (!child || !isAvailableStatus(child.status)) {
      return { kind: "closed" };
    }
    const lc = child.ephemeralLifecycle;
    if (
      lc.kind === "managed" ||
      lc.ownerSessionId !== ownerSessionId ||
      this.host.hasActiveSessionClients(childSessionId)
    ) {
      return { kind: "detached" };
    }
    if (lc.kind === "ephemeral-grace-pending") {
      clearTimeout(lc.timer);
    }

    const isDirtyOpen =
      child.supportsOpenSave && (child.dirty || child.sdkDirty);
    if (isDirtyOpen && dirtyPolicy === "keep-detached") {
      this.host.setSessionEphemeralLifecycle(childSessionId, {
        kind: "managed",
      });
      await this.host.onEmbeddedViewportDetached(childSessionId);
      await this.host.persistSessionState();
      return { kind: "kept-dirty-detached" };
    }

    if (isDirtyOpen && dirtyPolicy === "save") {
      const preserveDirtyDetached = async (): Promise<void> => {
        this.host.setSessionEphemeralLifecycle(childSessionId, {
          kind: "managed",
        });
        await this.host.onEmbeddedViewportDetached(childSessionId);
        await this.host.persistSessionState();
      };
      const saveTool = child.allTools.some((t) => t.name === "save")
        ? "save"
        : child.allTools.some((t) => t.name === "open_save")
          ? "open_save"
          : null;
      if (saveTool === null) {
        await preserveDirtyDetached();
        throw new EmbedSessionError(
          "EMBED_SAVE_FAILED",
          `Failed to save dirty embedded session "${childSessionId}" before closing: no save tool available.`,
          { sessionId: childSessionId },
        );
      }
      let called: {
        readonly result: CallToolResult;
        readonly isError?: boolean;
      };
      try {
        called = await this.host.callTool(
          childSessionId,
          saveTool,
          {},
          { caller: "app" },
        );
      } catch (cause) {
        await preserveDirtyDetached();
        if (cause instanceof HostError) {
          throw cause;
        }
        throw new EmbedSessionError(
          "EMBED_SAVE_FAILED",
          `Failed to save dirty embedded session "${childSessionId}" before closing: ${cause instanceof Error ? cause.message : String(cause)}`,
          { sessionId: childSessionId, tool: saveTool },
        );
      }
      if (called.isError === true || called.result.isError === true) {
        await preserveDirtyDetached();
        const detailText = called.result.content
          .filter(
            (item): item is { type: "text"; text: string } =>
              item.type === "text" && typeof item.text === "string",
          )
          .map((item) => item.text)
          .join(" ")
          .trim();
        throw new EmbedSessionError(
          "EMBED_SAVE_FAILED",
          detailText.length > 0
            ? `Failed to save dirty embedded session "${childSessionId}" before closing: ${detailText}`
            : `Failed to save dirty embedded session "${childSessionId}" before closing (tool "${saveTool}" returned an error).`,
          { sessionId: childSessionId, tool: saveTool },
        );
      }
    }

    await this.host.closeSessionForEmbed(
      childSessionId,
      "embed_parent_cleanup",
    );
    return { kind: "closed" };
  }

  async detachEmbed(
    callerSessionId: string,
    request: EmbedDetachRequest,
  ): Promise<EmbedDetachResult> {
    const spec = resolveEmbedDetachRequest(request, this.limits);
    const runtime = this.runtimes.get(spec.embedId);
    if (!runtime) {
      throw new EmbedSessionError(
        "EMBED_REVOKED",
        `Embedded attachment "${spec.embedId}" is no longer active.`,
        { embedId: spec.embedId },
      );
    }
    const att = runtime.attachment;
    if (att.parentSessionId !== callerSessionId) {
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        `Session "${callerSessionId}" does not own embedded attachment "${spec.embedId}".`,
        { embedId: spec.embedId, callerSessionId },
      );
    }

    const childSessionId = att.childSessionId;
    this.revokeRuntime(runtime, "detached");

    const child = this.host.getEmbedSessionRecord(childSessionId);
    if (!child || !isAvailableStatus(child.status)) {
      return {
        embedId: spec.embedId,
        childSessionId,
        outcome: { kind: "detached" },
      };
    }

    const lc = child.ephemeralLifecycle;
    const isOwnedEphemeral =
      lc.kind === "ephemeral-active" && lc.ownerSessionId === callerSessionId;

    if (
      !isOwnedEphemeral ||
      this.host.hasActiveSessionClients(childSessionId)
    ) {
      if (!this.host.hasActiveSessionClients(childSessionId)) {
        await this.host.onEmbeddedViewportDetached(childSessionId);
      }
      return {
        embedId: spec.embedId,
        childSessionId,
        outcome: { kind: "detached" },
      };
    }

    if (spec.graceMs > 0) {
      const deadlineMs = Date.now() + spec.graceMs;
      const timer = setTimeout(() => {
        void this.executeEphemeralCleanup(
          childSessionId,
          callerSessionId,
          spec.dirtyPolicy,
        ).catch(() => {});
      }, spec.graceMs);
      timer.unref();
      this.host.setSessionEphemeralLifecycle(childSessionId, {
        kind: "ephemeral-grace-pending",
        ownerSessionId: callerSessionId,
        timer,
        deadlineMs,
      });
      return {
        embedId: spec.embedId,
        childSessionId,
        outcome: { kind: "grace-scheduled", deadlineMs },
      };
    }

    const outcome = await this.executeEphemeralCleanup(
      childSessionId,
      callerSessionId,
      spec.dirtyPolicy,
    );
    return {
      embedId: spec.embedId,
      childSessionId,
      outcome,
    };
  }

  async detachAllForParent(
    parentSessionId: string,
    options?: {
      readonly graceMs?: number;
      readonly dirtyPolicy?: EmbedDetachDirtyPolicy;
    },
  ): Promise<void> {
    const parent = this.host.getEmbedSessionRecord(parentSessionId);
    const embedIds = parent
      ? [...parent.childEmbedIds]
      : [...this.runtimes.values()]
          .filter((r) => r.attachment.parentSessionId === parentSessionId)
          .map((r) => r.attachment.embedId);
    if (embedIds.length === 0) return;

    const graceMs = options?.graceMs ?? 0;
    const dirtyPolicy = options?.dirtyPolicy ?? "keep-detached";
    await Promise.allSettled(
      embedIds.map((embedId) =>
        this.detachEmbed(parentSessionId, {
          embedId,
          graceMs,
          dirtyPolicy,
        }),
      ),
    );
  }

  revokeAllForChild(childSessionId: string, reason: string): void {
    const toRevoke: AttachmentRuntimeState[] = [];
    for (const runtime of this.runtimes.values()) {
      if (runtime.attachment.childSessionId === childSessionId) {
        toRevoke.push(runtime);
      }
    }
    for (const runtime of toRevoke) {
      this.revokeRuntime(runtime, reason);
    }
  }

  async handleEmbedRpc(
    callerSessionId: string,
    request: EmbedRpcRequest,
  ): Promise<EmbedRpcResponse> {
    const rawReq: unknown = request;
    if (
      !isRecord(rawReq) ||
      typeof rawReq.embedId !== "string" ||
      !isRecord(rawReq.payload) ||
      rawReq.payload.jsonrpc !== "2.0" ||
      typeof rawReq.payload.method !== "string"
    ) {
      throw new EmbedSessionError(
        "VALIDATION_ERROR",
        "Invalid embed RPC request.",
        undefined,
        2,
      );
    }

    const runtime = this.runtimes.get(request.embedId);
    if (!runtime) {
      throw new EmbedSessionError(
        "EMBED_REVOKED",
        `Embedded attachment "${request.embedId}" is no longer active.`,
        { embedId: request.embedId },
      );
    }
    const att = runtime.attachment;
    if (att.parentSessionId !== callerSessionId) {
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        `Session "${callerSessionId}" does not own embedded attachment "${request.embedId}".`,
        { embedId: request.embedId, callerSessionId },
      );
    }

    const parent = this.host.getEmbedSessionRecord(att.parentSessionId);
    const child = this.host.getEmbedSessionRecord(att.childSessionId);
    if (
      !parent ||
      !child ||
      !isAvailableStatus(parent.status) ||
      !isAvailableStatus(child.status)
    ) {
      throw new EmbedSessionError(
        "EMBED_REVOKED",
        `Embedded session "${att.childSessionId}" is no longer available.`,
        { embedId: att.embedId, childSessionId: att.childSessionId },
      );
    }

    // Never send MCP Apps JSON-RPC to web-app-sdk or headless targets
    if (child.views.length === 0) {
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        `Session "${child.sessionId}" does not expose an MCP Apps UI protocol surface.`,
        { embedId: att.embedId, childSessionId: child.sessionId },
      );
    }

    const nowMs = Date.now();
    att.lastActivityAt = nowMs;
    if (att.surfaceToken.kind === "scoped-token") {
      att.surfaceToken = {
        kind: "scoped-token",
        tokenHash: att.surfaceToken.tokenHash,
        expiresAtMs: nowMs + this.limits.surfaceTokenTtlMs,
      };
    }

    const id =
      typeof request.payload.id === "string" ||
      typeof request.payload.id === "number"
        ? request.payload.id
        : null;
    const method = request.payload.method;
    const rpcParams = isRecord(request.payload.params)
      ? request.payload.params
      : {};

    try {
      if (method === "tools/call") {
        const toolName =
          typeof rpcParams.name === "string" ? rpcParams.name : "";
        if (!toolName) {
          return {
            embedId: att.embedId,
            payload: {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: 'Invalid params: "name" must be a non-empty string.',
              },
            },
          };
        }

        if (att.readOnly) {
          const toolSpec = child.allTools.find((t) => t.name === toolName);
          const isAllowedReadOnly =
            !isMutatingSaveToolName(toolName) &&
            toolSpec?.annotations?.readOnlyHint === true &&
            toolSpec.annotations.destructiveHint !== true;
          if (!isAllowedReadOnly) {
            return {
              embedId: att.embedId,
              payload: {
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32003,
                  message: `Embedded session is attached in read-only mode; mutating tool '${toolName}' is blocked.`,
                  data: {
                    errorCode: "EMBED_READ_ONLY",
                    toolName,
                    embedId: att.embedId,
                  },
                },
              },
            };
          }
        }

        const toolArgs = isRecord(rpcParams.arguments)
          ? rpcParams.arguments
          : {};
        const called = await this.host.callTool(
          child.sessionId,
          toolName,
          toolArgs,
          { caller: "app" },
        );
        return {
          embedId: att.embedId,
          payload: {
            jsonrpc: "2.0",
            id,
            result: called.result,
          },
        };
      }

      if (method === "resources/read") {
        const uri = typeof rpcParams.uri === "string" ? rpcParams.uri : "";
        if (!uri) {
          return {
            embedId: att.embedId,
            payload: {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: 'Invalid params: "uri" must be a non-empty string.',
              },
            },
          };
        }
        const result = await this.host.readSessionResource(
          child.sessionId,
          uri,
        );
        return {
          embedId: att.embedId,
          payload: {
            jsonrpc: "2.0",
            id,
            result,
          },
        };
      }

      if (method === "ui/update-model-context") {
        this.cachedModelContext.set(child.sessionId, rpcParams);
        return {
          embedId: att.embedId,
          payload: {
            jsonrpc: "2.0",
            id,
            result: {},
          },
        };
      }

      if (method === "tools/list") {
        const inspected = await this.host.inspectSession(child.sessionId);
        return {
          embedId: att.embedId,
          payload: {
            jsonrpc: "2.0",
            id,
            result: { tools: inspected.tools },
          },
        };
      }

      if (method === "resources/list") {
        const inspected = await this.host.inspectSession(child.sessionId);
        return {
          embedId: att.embedId,
          payload: {
            jsonrpc: "2.0",
            id,
            result: { resources: inspected.views },
          },
        };
      }

      return {
        embedId: att.embedId,
        payload: {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`,
          },
        },
      };
    } catch (cause) {
      return {
        embedId: att.embedId,
        payload: {
          jsonrpc: "2.0",
          id,
          error: mapErrorToJsonRpc(cause),
        },
      };
    }
  }

  async pollEmbedEvents(
    callerSessionId: string,
    request: EmbedEventsRequest,
    signal?: AbortSignal,
  ): Promise<EmbedEventsResponse> {
    const spec = resolveEmbedEventsRequest(request, this.limits);
    const runtime = this.runtimes.get(spec.embedId);
    if (!runtime) {
      throw new EmbedSessionError(
        "EMBED_REVOKED",
        `Embedded attachment "${spec.embedId}" is no longer active.`,
        { embedId: spec.embedId },
      );
    }
    const att = runtime.attachment;
    if (att.parentSessionId !== callerSessionId) {
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        `Session "${callerSessionId}" does not own embedded attachment "${spec.embedId}".`,
        { embedId: spec.embedId, callerSessionId },
      );
    }

    // Cancel any previous in-flight poll on this embedId (single active long-poll per embedId)
    if (runtime.activePollAbort) {
      runtime.activePollAbort.abort();
      runtime.activePollAbort = null;
    }

    runtime.lastDeliveredSeq = Math.max(
      runtime.lastDeliveredSeq,
      spec.afterSeq,
    );

    const buildResponse = (): EmbedEventsResponse => {
      const child = this.host.getEmbedSessionRecord(att.childSessionId);
      const snapshot = this.host.getSessionBrowserSnapshot(att.childSessionId);
      if (!snapshot) {
        throw new EmbedSessionError(
          "EMBED_REVOKED",
          `Embedded child session "${att.childSessionId}" no longer exists.`,
          { embedId: att.embedId, childSessionId: att.childSessionId },
        );
      }
      const snapshotSeq = child?.eventSeq ?? 0;
      const events = runtime.events.filter(
        (ev) => ev.kind === "embed-revoked" || ev.seq > spec.afterSeq,
      );
      const maxEventSeq = events.reduce(
        (max, ev) => (ev.seq > max ? ev.seq : max),
        snapshotSeq,
      );
      const seq = Math.max(snapshotSeq, maxEventSeq);
      runtime.lastDeliveredSeq = Math.max(runtime.lastDeliveredSeq, seq);
      return {
        embedId: att.embedId,
        seq,
        snapshot,
        events,
      };
    };

    const currentChild = this.host.getEmbedSessionRecord(att.childSessionId);
    const currentSeq = currentChild?.eventSeq ?? 0;
    const hasPendingEvents = runtime.events.some(
      (ev) => ev.kind === "embed-revoked" || ev.seq > spec.afterSeq,
    );
    if (
      currentSeq > spec.afterSeq ||
      hasPendingEvents ||
      spec.timeoutMs === 0 ||
      !currentChild ||
      !isAvailableStatus(currentChild.status) ||
      signal?.aborted
    ) {
      return buildResponse();
    }

    const pollController = new AbortController();
    runtime.activePollAbort = pollController;

    await new Promise<void>((resolveWait) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runtime.pollWaiters.delete(onWake);
        pollController.signal.removeEventListener("abort", done);
        signal?.removeEventListener("abort", done);
        if (runtime.activePollAbort === pollController) {
          runtime.activePollAbort = null;
        }
        resolveWait();
      };
      const onWake = (): void => {
        const latest = this.host.getEmbedSessionRecord(att.childSessionId);
        if (
          !this.runtimes.has(att.embedId) ||
          !latest ||
          latest.eventSeq > spec.afterSeq ||
          runtime.events.some(
            (ev) => ev.kind === "embed-revoked" || ev.seq > spec.afterSeq,
          ) ||
          !isAvailableStatus(latest.status)
        ) {
          done();
        }
      };
      const timer = setTimeout(done, spec.timeoutMs);
      timer.unref();
      runtime.pollWaiters.add(onWake);
      pollController.signal.addEventListener("abort", done, { once: true });
      signal?.addEventListener("abort", done, { once: true });
    });

    return buildResponse();
  }

  verifyEmbedToken(
    sessionId: string,
    rawToken: string | null | undefined,
  ): EmbedTokenVerificationResult {
    if (!rawToken || rawToken.trim().length === 0) {
      return {
        ok: false,
        code: "EMBED_REVOKED",
        message: "Missing or invalid embed token.",
      };
    }

    const candidateHash = hashEmbedToken(rawToken.trim());
    const nowMs = Date.now();
    for (const runtime of this.runtimes.values()) {
      const att = runtime.attachment;
      if (att.childSessionId !== sessionId) continue;
      if (att.surfaceToken.kind !== "scoped-token") continue;
      if (!timingSafeHexEqual(att.surfaceToken.tokenHash, candidateHash)) {
        continue;
      }

      if (nowMs > att.surfaceToken.expiresAtMs) {
        this.revokeRuntime(runtime, "token_expired");
        return {
          ok: false,
          code: "EMBED_REVOKED",
          message: "Embed token has expired.",
        };
      }

      const parent = this.host.getEmbedSessionRecord(att.parentSessionId);
      const child = this.host.getEmbedSessionRecord(att.childSessionId);
      if (
        !parent ||
        !child ||
        !isAvailableStatus(parent.status) ||
        !isAvailableStatus(child.status)
      ) {
        return {
          ok: false,
          code: "EMBED_REVOKED",
          message: "Embedded session attachment is no longer active.",
        };
      }

      if (!this.validateLiveInvariants(att)) {
        return {
          ok: false,
          code: "EMBED_NESTING_FORBIDDEN",
          message:
            "Embedded session nesting depth or cycle invariant is violated.",
        };
      }

      att.lastActivityAt = nowMs;
      att.surfaceToken = {
        kind: "scoped-token",
        tokenHash: att.surfaceToken.tokenHash,
        expiresAtMs: nowMs + this.limits.surfaceTokenTtlMs,
      };
      return { ok: true, attachment: att };
    }

    return {
      ok: false,
      code: "EMBED_REVOKED",
      message: "Embed token is invalid or has been revoked.",
    };
  }

  registerEmbedSseCloser(
    embedId: string,
    closeFn: (reason: string) => void,
  ): () => void {
    const runtime = this.runtimes.get(embedId);
    if (!runtime) {
      return () => {};
    }
    runtime.sseClosers.add(closeFn);
    return () => {
      runtime.sseClosers.delete(closeFn);
    };
  }
}

export function createEmbedKernelChannelHandler(options: {
  readonly manager: EmbedSessionManager;
  readonly callerSessionId: string;
  readonly canReadTarget: (
    target: string,
    swarm: string | null,
  ) => Promise<boolean> | boolean;
}): KernelChannelHandler {
  const callerAccess: EmbedCallerAccess = {
    kind: "scoped-app",
    canReadTarget: options.canReadTarget,
  };

  return {
    requiredCapability: IPAB_EMBED_CAPABILITY,
    onOpen(endpoint: KernelChannelEndpoint): void {
      const pendingControllers = new Set<AbortController>();

      const sendSafe = (payload: JsonRpcMessage): void => {
        if (endpoint.closed) return;
        void endpoint.send(payload).catch(() => {});
      };

      endpoint.onMessage((rawMsg) => {
        if (!isRecord(rawMsg)) return;
        const isJsonRpc = rawMsg.jsonrpc === "2.0";
        const id =
          typeof rawMsg.id === "string" || typeof rawMsg.id === "number"
            ? rawMsg.id
            : null;
        const op = isJsonRpc
          ? typeof rawMsg.method === "string"
            ? rawMsg.method
            : ""
          : typeof rawMsg.op === "string"
            ? rawMsg.op
            : "";
        const reqPayload = isJsonRpc ? rawMsg.params : rawMsg.request;

        const controller = new AbortController();
        pendingControllers.add(controller);

        void (async () => {
          try {
            let result: unknown;
            if (op === "open") {
              result = await options.manager.openEmbed(
                options.callerSessionId,
                reqPayload as EmbedSessionOpenRequest,
                callerAccess,
              );
            } else if (op === "detach") {
              result = await options.manager.detachEmbed(
                options.callerSessionId,
                reqPayload as EmbedDetachRequest,
              );
            } else if (op === "rpc") {
              result = await options.manager.handleEmbedRpc(
                options.callerSessionId,
                reqPayload as EmbedRpcRequest,
              );
            } else if (op === "events") {
              result = await options.manager.pollEmbedEvents(
                options.callerSessionId,
                reqPayload as EmbedEventsRequest,
                controller.signal,
              );
            } else {
              throw new EmbedSessionError(
                "VALIDATION_ERROR",
                `Unknown embed channel operation "${op}".`,
                { op },
                2,
              );
            }

            if (isJsonRpc) {
              sendSafe({ jsonrpc: "2.0", id, result });
            } else {
              sendSafe({ id, ok: true, result });
            }
          } catch (cause) {
            const errorCode =
              cause instanceof HostError ? cause.code : "OPERATION_FAILED";
            const errorMessage =
              cause instanceof Error ? cause.message : String(cause);
            const errorDetails =
              cause instanceof HostError && cause.details !== undefined
                ? cause.details
                : undefined;

            if (isJsonRpc) {
              sendSafe({
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32000,
                  message: errorMessage,
                  data: {
                    errorCode,
                    ...(errorDetails ?? {}),
                  },
                },
              });
            } else {
              sendSafe({
                id,
                ok: false,
                error: {
                  code: errorCode,
                  message: errorMessage,
                  ...(errorDetails !== undefined
                    ? { details: errorDetails }
                    : {}),
                },
              });
            }
          } finally {
            pendingControllers.delete(controller);
          }
        })();
      });

      endpoint.onClose(() => {
        for (const controller of pendingControllers) {
          controller.abort();
        }
        pendingControllers.clear();
        void options.manager
          .detachAllForParent(options.callerSessionId, { graceMs: 0 })
          .catch(() => {});
      });
    },
  };
}
