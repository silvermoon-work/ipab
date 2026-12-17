import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import {
  IPAB_EMBED_CHANNEL_NAME,
  type KernelChannelEndpoint,
  type KernelChannelHandler,
} from "@ipab/app-protocol/protocol";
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
  SessionCloseResult,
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

export { IPAB_EMBED_CHANNEL_NAME };
export const IPAB_EMBED_CAPABILITY = "session.embed" as const;
export const EMBED_SHELL_PROTOCOL = "ipab:embed/v1" as const;
export const EMBED_TOKEN_HEADER_NAME = "x-ipab-embed-token" as const;

const CONFIGURED_CONSOLE_IDENTITY = Symbol("ipab.configuredConsole");

export type EmbedAttachMode = "attach" | "ephemeral_spawn";
export type EmbedUiKind = "mcp-app" | "web-app" | "none";

export type EmbedErrorCode =
  | "EMBED_FORBIDDEN"
  | "EMBED_CYCLE_DETECTED"
  | "EMBED_SELF_APP_FORBIDDEN"
  | "EMBED_NESTING_FORBIDDEN"
  | "EMBED_REVOKED"
  | "EMBED_INIT_TIMEOUT"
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
  readonly snapshot: SessionBrowserSnapshot & {
    readonly retainedBundleCid?: string;
  };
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
      readonly resolveTarget: (
        spec: EmbedSessionTargetSpec,
        signal: AbortSignal,
      ) => Promise<ResolvedOpenTarget>;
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
  readonly eventSeq: number;
}

export interface EmbedSessionManagerOptions {
  readonly spawnOpenTimeoutMs?: number;
}

const DEFAULT_EMBED_SPAWN_STARTUP_FALLBACK_MS = 15_000;

export interface EmbedRegistryHost {
  getStartupTimeoutMs?(): number;
  getMaxEmbedsPerParent?(): number;
  retainEmbedSave?(
    parent: string,
    child: string,
    cid: string,
    live: () => boolean,
    verified: () => void,
    retrying: boolean,
  ): Promise<void>;
  beginEmbedSave?(child: string): void;
  revokeViewGrants?(sessionId: string, embedId: string): void;
  matchesEmbedScope?(
    child: string,
    parent: string,
    target: ResolvedOpenTarget,
    newSession: boolean,
  ): boolean;
  getEmbedSessionRecord(sessionId: string): EmbedHostSessionRecord | null;
  getDaemonPort(): number | null;
  getConfiguredConsoleCid(): string | null;
  isConsoleSession(sessionId: string): boolean;
  hasActiveSessionClients(sessionId: string): boolean;
  getSessionBrowserSnapshot(sessionId: string): SessionBrowserSnapshot | null;
  getSessionBrowserHostPath(sessionId: string): string | null;
  getPreferredViewUri(sessionId: string): string | null;
  resolveViewFramePath(
    sessionId: string,
    viewUri?: string,
    embedId?: string | null,
  ): string | null;
  renewViewGrantsForEmbed?(
    sessionId: string,
    embedId: string,
    expiresAtMs: number,
  ): void;
  sweepExpiredViewGrants?(nowMs?: number): number;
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
  resolveOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    signal?: AbortSignal,
  ): Promise<ResolvedOpenTarget | null>;
  findReusableSessionForEmbed(
    reuseKey: string,
    eligible?: (id: string) => boolean,
  ): string | null;
  getInFlightOpenForEmbed(
    reuseKey: string,
    signal?: AbortSignal,
  ): {
    readonly promise: Promise<string>;
    readonly ownerSessionId: string | null;
  } | null;
  spawnOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    preResolved: ResolvedOpenTarget | null,
    parentSessionId: string,
    signal?: AbortSignal,
  ): Promise<string>;
  closeSessionForEmbed(
    sessionId: string,
    reason: "embed_parent_cleanup",
  ): Promise<SessionCloseResult | void>;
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
  "negotiate-close",
  "keep-detached",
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
    maxEmbedsPerParent: assertNonNegativeInteger(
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
  const dirtyPolicy: unknown = request.dirtyPolicy ?? "negotiate-close";
  if (dirtyPolicy === "save" || dirtyPolicy === "discard") {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `dirtyPolicy "${dirtyPolicy}" is no longer supported; use "negotiate-close" to let the child app handle shutdown or "keep-detached" to keep it running in the background.`,
      undefined,
      2,
    );
  }
  if (
    typeof dirtyPolicy !== "string" ||
    !ALLOWED_DIRTY_POLICIES.has(dirtyPolicy)
  ) {
    throw new EmbedSessionError(
      "VALIDATION_ERROR",
      `Invalid embed dirtyPolicy "${String(dirtyPolicy)}"; expected "negotiate-close" or "keep-detached".`,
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
    toolName === "open_finish" ||
    toolName === "save_draft" ||
    toolName === "update_draft" ||
    toolName === "clear_draft" ||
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
      error.code === "EMBED_INIT_TIMEOUT" ||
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
  readonly authorized?: () => boolean;
  readonly retainedListeners: Set<() => void>;
  retainedBundleCid?: string;
  readonly pendingSaves: Set<string>;
  seqOffset: number;
  readonly scope?: AbortSignal;
  readonly attachment: EmbedAttachment;
  readonly events: EmbedControlEvent[];
  lastViewUrisKey: string;
  lastDeliveredSeq: number;
  unsubscribe: (() => void) | null;
  activePollAbort: AbortController | null;
  readonly sseClosers: Set<(reason: string) => void>;
  readonly pollWaiters: Set<() => void>;
}

interface PendingOpen {
  readonly authorized?: () => boolean;
  readonly controller: AbortController;
  readonly scope?: AbortSignal;
  readonly revoke: () => void;
  readonly check: () => void;
  readonly release: () => void;
  target?: ResolvedOpenTarget;
  newSession?: boolean;
  embedId?: string;
}

export class EmbedSessionManager {
  readonly limits: EmbedLimitsConfig;
  private readonly host: EmbedRegistryHost;
  private readonly explicitSpawnOpenTimeoutMs: number | undefined;
  private readonly runtimes = new Map<string, AttachmentRuntimeState>();
  private readonly pending = new Map<string, Set<PendingOpen>>();
  private readonly launches = new Map<
    string,
    { refs: number; child?: string }
  >();
  private readonly saves = new Map<string, Promise<void>>();
  private readonly parentSaves = new Map<string, Set<Promise<void>>>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private sweepTimer: NodeJS.Timeout | undefined;

  private trackCleanup(task: Promise<void>): Promise<void> {
    const tracked = task
      .catch(() => {})
      .finally(() => {
        this.pendingCleanups.delete(tracked);
      });
    this.pendingCleanups.add(tracked);
    return tracked;
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.runtimes.size === 0) return;
    const intervalMs = Math.min(
      60_000,
      Math.max(1_000, Math.floor(this.limits.surfaceTokenTtlMs / 2)),
    );
    this.sweepTimer = setInterval(() => {
      void this.sweepExpiredTokens().catch(() => {});
    }, intervalMs);
    this.sweepTimer.unref();
  }

  private stopSweepTimerIfIdle(): void {
    if (this.runtimes.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  async drainPendingCleanups(): Promise<void> {
    while (this.pendingCleanups.size > 0) {
      await Promise.allSettled([...this.pendingCleanups]);
    }
  }

  async sweepExpiredTokens(nowMs = Date.now()): Promise<number> {
    this.host.sweepExpiredViewGrants?.(nowMs);
    const expired: Array<{ parentSessionId: string; embedId: string }> = [];
    for (const runtime of this.runtimes.values()) {
      const att = runtime.attachment;
      if (
        att.surfaceToken.kind === "scoped-token" &&
        nowMs >= att.surfaceToken.expiresAtMs
      ) {
        expired.push({
          parentSessionId: att.parentSessionId,
          embedId: att.embedId,
        });
      }
    }
    if (expired.length === 0) {
      this.stopSweepTimerIfIdle();
      return 0;
    }
    await Promise.allSettled(
      expired.map((item) =>
        this.trackCleanup(
          this.detachEmbed(item.parentSessionId, {
            embedId: item.embedId,
          }).then(() => undefined),
        ),
      ),
    );
    this.stopSweepTimerIfIdle();
    return expired.length;
  }

  constructor(
    host: EmbedRegistryHost,
    limits?: Partial<EmbedLimitsConfig>,
    options?: EmbedSessionManagerOptions,
  ) {
    this.host = host;
    this.limits = resolveEmbedLimitsConfig(limits);
    this.explicitSpawnOpenTimeoutMs =
      options?.spawnOpenTimeoutMs !== undefined
        ? assertPositiveInteger(
            options.spawnOpenTimeoutMs,
            "options.spawnOpenTimeoutMs",
          )
        : undefined;
  }

  private resolveOpenTimeoutMs(kind: EmbedSessionOpenSpec["kind"]): number {
    if (kind === "session") {
      return this.limits.initHandshakeTimeoutMs;
    }
    if (this.explicitSpawnOpenTimeoutMs !== undefined) {
      return this.explicitSpawnOpenTimeoutMs;
    }
    const startupTimeoutMs =
      this.host.getStartupTimeoutMs?.() ??
      DEFAULT_EMBED_SPAWN_STARTUP_FALLBACK_MS;
    return Math.max(
      this.limits.initHandshakeTimeoutMs,
      startupTimeoutMs + this.limits.initHandshakeTimeoutMs,
    );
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
    const configuredConsoleCid = normalizeAppRef(
      this.host.getConfiguredConsoleCid(),
    );
    return configuredConsoleCid !== null && normalized === configuredConsoleCid;
  }

  private isConsoleSessionRecord(session: EmbedHostSessionRecord): boolean {
    return (
      this.host.isConsoleSession(session.sessionId) ||
      this.isConsoleRef(session.appCid)
    );
  }

  private embedAppIdentity(
    record: EmbedHostSessionRecord | null | undefined,
  ): string | symbol | null {
    if (!record) return null;
    if (this.isConsoleSessionRecord(record)) {
      return CONFIGURED_CONSOLE_IDENTITY;
    }
    return normalizeAppRef(record.appCid);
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

  private resolveEffectiveMaxEmbedsPerParent(): number {
    const dynamic = this.host.getMaxEmbedsPerParent?.();
    return dynamic !== undefined
      ? assertNonNegativeInteger(dynamic, "limits.maxEmbedsPerParent")
      : this.limits.maxEmbedsPerParent;
  }

  private assertParentCanEmbed(
    parent: EmbedHostSessionRecord,
    pending = 0,
  ): void {
    if (!isAvailableStatus(parent.status)) {
      throw new EmbedSessionError(
        "EMBED_SESSION_UNAVAILABLE",
        `Parent session "${parent.sessionId}" is in status "${parent.status}" and cannot host embedded sessions.`,
        { sessionId: parent.sessionId, status: parent.status },
      );
    }
    const maxEmbedsPerParent = this.resolveEffectiveMaxEmbedsPerParent();
    if (
      maxEmbedsPerParent > 0 &&
      parent.childEmbedIds.size + pending >= maxEmbedsPerParent
    ) {
      throw new EmbedSessionError(
        "EMBED_QUOTA_EXCEEDED",
        `Parent session "${parent.sessionId}" reached the maximum concurrent embedded sessions (${String(maxEmbedsPerParent)}).`,
        {
          parentSessionId: parent.sessionId,
          maxEmbedsPerParent,
          activeEmbeds: parent.childEmbedIds.size,
        },
      );
    }
  }

  private ancestorApps(parent: EmbedHostSessionRecord): Set<string | symbol> {
    const apps = new Set<string | symbol>();
    const ids = this.collectAncestors(parent.sessionId);
    ids.add(parent.sessionId);
    for (const id of ids) {
      const record = this.host.getEmbedSessionRecord(id);
      const app = this.embedAppIdentity(record);
      if (app !== null) apps.add(app);
    }
    return apps;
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

    // Session cycles take precedence over repeated App identity.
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

    const apps = this.ancestorApps(parent);
    const queue = [child];
    const seen = new Set<string>();
    while (queue.length) {
      const current = queue.pop()!;
      if (seen.has(current.sessionId)) continue;
      seen.add(current.sessionId);
      const app = this.embedAppIdentity(current);
      if (app !== null && apps.has(app))
        throw new EmbedSessionError(
          "EMBED_SELF_APP_FORBIDDEN",
          "The same App cannot recur on an embed path.",
        );
      for (const id of current.childEmbedIds) {
        const att = this.getAttachment(id);
        const next = att && this.host.getEmbedSessionRecord(att.childSessionId);
        if (next) queue.push(next);
      }
    }
  }

  private validateLiveInvariants(att: EmbedAttachment): boolean {
    const parent = this.host.getEmbedSessionRecord(att.parentSessionId);
    const child = this.host.getEmbedSessionRecord(att.childSessionId);
    if (!parent || !child) return false;
    try {
      this.validateAttachGraph(parent, child);
      return true;
    } catch {
      return false;
    }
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
    readonly pending: PendingOpen;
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
    params.pending.embedId = embedId;
    params.pending.release();

    const runtime: AttachmentRuntimeState = {
      ...(params.pending.authorized
        ? { authorized: params.pending.authorized }
        : {}),
      retainedListeners: new Set(),
      seqOffset: 0,
      pendingSaves: new Set(),
      ...(params.pending.scope ? { scope: params.pending.scope } : {}),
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
    this.ensureSweepTimer();

    runtime.unsubscribe = this.host.subscribeSessionEvents(
      params.child.sessionId,
      (ev) => {
        this.pushDiscreteEvent(runtime, {
          kind: "session-state",
          seq: ev.eventSeq + runtime.seqOffset,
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
              seq: ev.eventSeq + runtime.seqOffset,
              viewUris: freshChild.views.map((v) => v.uri),
            });
          }
        }
      },
    );

    return { attachment, rawToken };
  }

  private validateAndRegisterAttachment(params: {
    readonly pending: PendingOpen;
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
    params.pending.check();
    if (
      params.pending.target &&
      !this.host.matchesEmbedScope?.(
        freshChild.sessionId,
        freshParent.sessionId,
        params.pending.target,
        !!params.pending.newSession,
      )
    )
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        "The scoped child is no longer reusable.",
      );
    this.validateAttachGraph(freshParent, freshChild);
    this.assertParentCanEmbed(freshParent);

    const { attachment, rawToken } = this.registerAttachment({
      pending: params.pending,
      parent: freshParent,
      child: freshChild,
      attachMode: params.attachMode,
      viewUri: params.viewUri,
      readOnly: params.readOnly,
      issueSurfaceToken: params.issueSurfaceToken,
    });
    this.reconcileLifecycleOnAttach(freshParent.sessionId, freshChild);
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
    readonly pending: PendingOpen;
    readonly parent: EmbedHostSessionRecord;
    readonly child: EmbedHostSessionRecord;
    readonly attachMode: EmbedAttachMode;
    readonly requestedViewUri: string | null;
    readonly readOnly: boolean;
  }): Promise<EmbedSessionHandle> {
    const { parent, child, attachMode, requestedViewUri, readOnly } = params;

    await this.host.ensureSessionReady(child.sessionId);
    params.pending.check();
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
          pending: params.pending,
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
          pending: params.pending,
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
      null,
    );

    if (framePath === null) {
      const fetched = await this.host.fetchViewHtml(
        freshChild.sessionId,
        selectedViewUri,
      );
      params.pending.check();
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
        null,
      );
      if (framePath === null) {
        await this.host.registerInlineAssetHtml(
          freshChild.sessionId,
          selectedViewUri,
          fetched.html,
        );
        params.pending.check();
        framePath = this.host.resolveViewFramePath(
          freshChild.sessionId,
          selectedViewUri,
          null,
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
      pending: params.pending,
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

    params.pending.check();
    const frameUrl = this.buildOriginUrl(
      this.host.resolveViewFramePath(
        registeredChild.sessionId,
        selectedViewUri,
        attachment.embedId,
      ) ?? framePath,
    );
    const embedShellPath = `/ui/sessions/${encodeURIComponent(registeredChild.sessionId)}/embed?embedToken=${encodeURIComponent(rawToken ?? "")}`;
    const embedShellUrl = this.buildOriginUrl(embedShellPath);
    const browserHostPath = params.pending.target
      ? embedShellPath
      : this.host.getSessionBrowserHostPath(registeredChild.sessionId);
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
    scope?: AbortSignal,
    authorized?: () => boolean,
  ): Promise<EmbedSessionHandle> {
    const spec = normalizeEmbedSessionOpenRequest(request);
    if (
      callerAccess.kind === "scoped-app" &&
      spec.kind === "target" &&
      request.kind === "target" &&
      ((request.appCid != null && spec.appCid === null) ||
        (request.swarm != null && spec.swarm === null))
    )
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        "Invalid App or Swarm reference.",
      );
    const parent = this.host.getEmbedSessionRecord(parentSessionId);
    if (!parent) {
      throw new EmbedSessionError(
        "SESSION_NOT_FOUND",
        `Parent session "${parentSessionId}" not found.`,
        { sessionId: parentSessionId },
      );
    }

    if (spec.kind === "session" && callerAccess.kind === "scoped-app")
      throw new EmbedSessionError(
        "EMBED_FORBIDDEN",
        "Attaching by sessionId requires privileged session.embed permission.",
      );
    const slots = this.pending.get(parentSessionId) ?? new Set<PendingOpen>();
    this.assertParentCanEmbed(parent, slots.size);
    const controller = new AbortController();
    const openTimeoutMs = this.resolveOpenTimeoutMs(spec.kind);
    let abortKind: "revoked" | "timeout" | null = null;
    const revoked = () =>
      new EmbedSessionError("EMBED_REVOKED", "Embedding scope was revoked.");
    const timedOut = () =>
      new EmbedSessionError(
        "EMBED_INIT_TIMEOUT",
        `Embedding initialization timed out after ${String(openTimeoutMs)}ms.`,
        { timeoutMs: openTimeoutMs, kind: spec.kind },
      );
    const revokePending = () => {
      abortKind = "revoked";
      controller.abort();
    };
    const timeoutPending = () => {
      if (abortKind === null && !scope?.aborted && authorized?.() !== false) {
        abortKind = "timeout";
      }
      controller.abort();
    };
    const resolveAbortError = (): EmbedSessionError => {
      if (
        scope?.aborted ||
        authorized?.() === false ||
        (pending.embedId !== undefined &&
          !this.runtimes.has(pending.embedId)) ||
        abortKind === "revoked"
      ) {
        return revoked();
      }
      if (abortKind === "timeout") {
        return timedOut();
      }
      return revoked();
    };
    const pending: PendingOpen = {
      controller,
      ...(authorized ? { authorized } : {}),
      ...(scope ? { scope } : {}),
      revoke: revokePending,
      check: () => {
        if (
          controller.signal.aborted ||
          scope?.aborted ||
          authorized?.() === false ||
          (pending.embedId && !this.runtimes.has(pending.embedId))
        )
          throw resolveAbortError();
      },
      release: () => {
        slots.delete(pending);
        if (!slots.size && this.pending.get(parentSessionId) === slots)
          this.pending.delete(parentSessionId);
      },
    };
    pending.check();
    slots.add(pending);
    this.pending.set(parentSessionId, slots);
    scope?.addEventListener("abort", revokePending, { once: true });
    const timer = setTimeout(timeoutPending, openTimeoutMs);
    timer.unref();
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          pending.release();
          reject(resolveAbortError());
        },
        { once: true },
      );
    });
    try {
      const result = await Promise.race([
        this.openReserved(parent, spec, callerAccess, pending),
        cancelled,
      ]);
      pending.check();
      return result;
    } catch (error) {
      if (pending.embedId && this.runtimes.has(pending.embedId))
        await this.detachEmbed(parentSessionId, {
          embedId: pending.embedId,
          graceMs: 0,
        }).catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
      scope?.removeEventListener("abort", revokePending);
      pending.release();
    }
  }

  private async openReserved(
    parent: EmbedHostSessionRecord,
    spec: EmbedSessionOpenSpec,
    callerAccess: EmbedCallerAccess,
    pending: PendingOpen,
  ): Promise<EmbedSessionHandle> {
    const parentSessionId = parent.sessionId;
    if (spec.kind === "session") {
      if (callerAccess.kind !== "privileged-console") {
        throw new EmbedSessionError(
          "EMBED_FORBIDDEN",
          'Attaching by sessionId requires privileged "session.embed" permission.',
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

      return await this.finalizeHandleForChild({
        pending,
        parent,
        child,
        attachMode: "attach",
        requestedViewUri: spec.viewUri,
        readOnly: spec.readOnly,
      });
    }

    // kind === "target"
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
    const preResolved =
      callerAccess.kind === "scoped-app"
        ? await callerAccess.resolveTarget(spec, pending.controller.signal)
        : await this.host.resolveOpenTargetForEmbed(
            spec,
            pending.controller.signal,
          );
    pending.check();
    if (callerAccess.kind === "scoped-app" && preResolved) {
      pending.target = preResolved;
      pending.newSession = spec.newSession;
    }

    // Re-fetch parent after async target resolution
    const parentAfterResolve = this.host.getEmbedSessionRecord(parentSessionId);
    if (!parentAfterResolve) {
      throw new EmbedSessionError(
        "SESSION_NOT_FOUND",
        `Parent session "${parentSessionId}" not found.`,
        { sessionId: parentSessionId },
      );
    }
    this.assertParentCanEmbed(parentAfterResolve);
    const finalApp = normalizeAppRef(preResolved?.appCid ?? spec.appCid);
    if (finalApp && this.ancestorApps(parentAfterResolve).has(finalApp))
      throw new EmbedSessionError(
        "EMBED_SELF_APP_FORBIDDEN",
        "The same App cannot recur on an embed path.",
      );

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
    const key =
      !spec.newSession && reuseKey ? reuseKey : randomBytes(16).toString("hex");
    const launch = this.launches.get(key) ?? { refs: 0 };
    this.launches.set(key, launch);
    launch.refs++;
    const matches = (id: string) =>
      !pending.target ||
      this.host.matchesEmbedScope?.(
        id,
        parentSessionId,
        pending.target,
        false,
      ) === true;
    const reuse = async (
      currentParent: EmbedHostSessionRecord,
      child: EmbedHostSessionRecord,
    ) => {
      this.validateAttachGraph(currentParent, child);
      this.assertParentCanEmbed(currentParent);
      try {
        return await this.finalizeHandleForChild({
          pending,
          parent: currentParent,
          child,
          attachMode: "attach",
          requestedViewUri: spec.viewUri,
          readOnly: spec.readOnly,
        });
      } catch (error) {
        pending.check();
        if (!pending.target || pending.embedId || matches(child.sessionId))
          throw error;
        return null;
      }
    };
    try {
      // Synchronous check for reusable session or in-flight open coalescing
      if (!spec.newSession && reuseKey !== null) {
        const existingId = this.host.findReusableSessionForEmbed(
          reuseKey,
          matches,
        );
        if (existingId !== null) {
          const existing = this.host.getEmbedSessionRecord(existingId);
          if (
            existing &&
            isAvailableStatus(existing.status) &&
            matches(existingId)
          ) {
            const attached = await reuse(parentAfterResolve, existing);
            if (attached) return attached;
          }
        }

        const inFlight = this.host.getInFlightOpenForEmbed(
          reuseKey,
          pending.controller.signal,
        );
        if (inFlight !== null) {
          const createdId = await inFlight.promise;
          pending.check();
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
          if (
            created &&
            isAvailableStatus(created.status) &&
            matches(createdId)
          ) {
            const attached = await reuse(parentAfterWait, created);
            if (attached) return attached;
          }
        }
      }

      // Spawn new ephemeral child session (registers inFlightOpenByKey synchronously before first await!)
      const cleanupOrphan = async (childId: string): Promise<void> => {
        const current = this.host.getEmbedSessionRecord(childId);
        if (
          current &&
          isAvailableStatus(current.status) &&
          current.ephemeralLifecycle.kind === "ephemeral-active" &&
          !current.embeddedViewports.size &&
          !this.host.hasActiveSessionClients(current.sessionId)
        ) {
          await this.host
            .closeSessionForEmbed(current.sessionId, "embed_parent_cleanup")
            .catch(() => {});
        }
      };
      const spawnPromise = this.host.spawnOpenTargetForEmbed(
        spec,
        preResolved,
        parentSessionId,
        pending.controller.signal,
      );
      void spawnPromise
        .then((childId) => {
          launch.child = childId;
          if (!launch.refs) {
            void this.trackCleanup(cleanupOrphan(childId));
          }
        })
        .catch(() => {});
      const spawnedId = await spawnPromise;
      launch.child = spawnedId;
      pending.check();
      const spawned = this.host.getEmbedSessionRecord(spawnedId);
      if (!spawned) {
        throw new EmbedSessionError(
          "EMBED_SESSION_UNAVAILABLE",
          `Spawned session "${spawnedId}" disappeared before embedding.`,
          { sessionId: spawnedId },
        );
      }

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
        pending,
        parent: freshParent,
        child: spawned,
        attachMode: "ephemeral_spawn",
        requestedViewUri: spec.viewUri,
        readOnly: spec.readOnly,
      });
    } finally {
      launch.refs--;
      if (!launch.refs && this.launches.get(key) === launch)
        this.launches.delete(key);
      const current =
        !launch.refs && launch.child
          ? this.host.getEmbedSessionRecord(launch.child)
          : null;
      if (
        current &&
        isAvailableStatus(current.status) &&
        current.ephemeralLifecycle.kind === "ephemeral-active" &&
        !current.embeddedViewports.size &&
        !this.host.hasActiveSessionClients(current.sessionId)
      ) {
        await this.host
          .closeSessionForEmbed(current.sessionId, "embed_parent_cleanup")
          .catch(() => {});
      }
    }
  }

  private revokeRuntime(runtime: AttachmentRuntimeState, reason: string): void {
    const att = runtime.attachment;
    att.surfaceToken = { kind: "none" };
    this.runtimes.delete(att.embedId);
    this.stopSweepTimerIfIdle();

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
    runtime.retainedListeners.clear();
    runtime.pendingSaves.clear();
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
      this.host.revokeViewGrants?.(child.sessionId, att.embedId);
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

    if (dirtyPolicy === "keep-detached") {
      this.host.setSessionEphemeralLifecycle(childSessionId, {
        kind: "managed",
      });
      await this.host.onEmbeddedViewportDetached(childSessionId);
      await this.host.persistSessionState();
      return { kind: "kept-dirty-detached" };
    }

    const closeResult = await this.host.closeSessionForEmbed(
      childSessionId,
      "embed_parent_cleanup",
    );
    if (
      closeResult &&
      (closeResult.negotiation.outcome === "rejected" ||
        closeResult.negotiation.outcome === "timed_out")
    ) {
      this.host.setSessionEphemeralLifecycle(childSessionId, {
        kind: "managed",
      });
      await this.host.onEmbeddedViewportDetached(childSessionId);
      await this.host.persistSessionState();
      const reason =
        closeResult.negotiation.appReason ??
        (closeResult.negotiation.outcome === "timed_out"
          ? "Embedded child session did not exit within shutdown grace period; kept running in background."
          : "Embedded child session rejected shutdown; kept running in background.");
      return { kind: "kept-dirty-detached", reason };
    }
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
        const current =
          this.host.getEmbedSessionRecord(childSessionId)?.ephemeralLifecycle;
        if (
          current?.kind !== "ephemeral-grace-pending" ||
          current.timer !== timer
        )
          return;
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
      readonly scope?: AbortSignal;
    },
  ): Promise<void> {
    for (const pending of this.pending.get(parentSessionId) ?? []) {
      if (!options?.scope || pending.scope === options.scope) pending.revoke();
    }
    const parent = this.host.getEmbedSessionRecord(parentSessionId);
    const embedIds = parent
      ? [...parent.childEmbedIds]
      : [...this.runtimes.values()]
          .filter((r) => r.attachment.parentSessionId === parentSessionId)
          .map((r) => r.attachment.embedId);
    if (embedIds.length === 0) return;

    const graceMs = options?.graceMs ?? 0;
    const dirtyPolicy = options?.dirtyPolicy ?? "negotiate-close";
    await Promise.allSettled(
      embedIds
        .filter(
          (id) =>
            !options?.scope || this.runtimes.get(id)?.scope === options.scope,
        )
        .map((embedId) =>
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

  async drainSaves(sessionId: string): Promise<void> {
    await Promise.all([
      this.saves.get(sessionId),
      ...(this.parentSaves.get(sessionId) ?? []),
    ]);
  }

  private async serializeSave<T>(
    runtime: AttachmentRuntimeState,
    work: () => Promise<T>,
  ): Promise<T> {
    const {
      childSessionId: child,
      parentSessionId: parent,
      embedId,
    } = runtime.attachment;
    const result = (this.saves.get(child) ?? Promise.resolve()).then(() => {
      if (this.runtimes.get(embedId) !== runtime)
        throw new EmbedSessionError("EMBED_REVOKED", "Attachment released.");
      return work();
    });
    const done = result.then(
      () => {},
      () => {},
    );
    this.saves.set(child, done);
    const refs = this.parentSaves.get(parent) ?? new Set<Promise<void>>();
    refs.add(done);
    this.parentSaves.set(parent, refs);
    try {
      return await result;
    } finally {
      if (this.saves.get(child) === done) this.saves.delete(child);
      refs.delete(done);
      if (!refs.size) this.parentSaves.delete(parent);
    }
  }

  private async handOff(
    runtime: AttachmentRuntimeState,
    value: unknown,
    retrying = false,
  ): Promise<void> {
    const att = runtime.attachment;
    const live = () => this.runtimes.get(att.embedId) === runtime;
    const failed = new EmbedSessionError(
      "EMBED_SAVE_FAILED",
      "Saved Bundle could not be retained by the parent.",
    );
    try {
      if (typeof value !== "string" || !this.host.retainEmbedSave) throw failed;
      const cid = CID.parse(value).toV1().toString();
      await this.host.retainEmbedSave(
        att.parentSessionId,
        att.childSessionId,
        cid,
        live,
        () => {
          if (live()) runtime.pendingSaves.add(cid);
        },
        retrying,
      );
      if (!live())
        throw new EmbedSessionError("EMBED_REVOKED", "Attachment released.");
      runtime.pendingSaves.delete(cid);
      runtime.retainedBundleCid = cid;
      runtime.seqOffset++;
      for (const wake of runtime.pollWaiters) wake();
      for (const notify of runtime.retainedListeners) {
        try {
          notify();
        } catch {
          runtime.retainedListeners.delete(notify);
        }
      }
    } catch (error) {
      if (!live())
        throw new EmbedSessionError("EMBED_REVOKED", "Attachment released.");
      if (error instanceof EmbedSessionError && error.code === "EMBED_REVOKED")
        throw error;
      throw failed;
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
        const call = () =>
          this.host.callTool(child.sessionId, toolName, toolArgs, {
            caller: "app",
          });
        const called =
          toolName === "save" || toolName === "open_save"
            ? await this.serializeSave(runtime, async () => {
                this.host.beginEmbedSave?.(child.sessionId);
                const response = await call();
                const saved = response.result.structuredContent;
                if (
                  !response.isError &&
                  !response.result.isError &&
                  saved?.status === "saved"
                )
                  await this.handOff(runtime, saved.bundleCid);
                return response;
              })
            : await call();
        if (!this.runtimes.has(att.embedId))
          throw new EmbedSessionError("EMBED_REVOKED", "Attachment released.");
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
        return {
          embedId: att.embedId,
          payload: {
            jsonrpc: "2.0",
            id,
            result: {
              tools: child.allTools.filter((tool) =>
                tool.visibility.includes("app"),
              ),
            },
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

    if (runtime.pendingSaves.size)
      await this.serializeSave(runtime, async () => {
        for (const cid of runtime.pendingSaves)
          await this.handOff(runtime, cid, true);
      });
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
      const snapshotSeq = (child?.eventSeq ?? 0) + runtime.seqOffset;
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
        snapshot: this.projectSnapshot(runtime, snapshot),
        events,
      };
    };

    const currentChild = this.host.getEmbedSessionRecord(att.childSessionId);
    const currentSeq = (currentChild?.eventSeq ?? 0) + runtime.seqOffset;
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
          latest.eventSeq + runtime.seqOffset > spec.afterSeq ||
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

      if (nowMs >= att.surfaceToken.expiresAtMs) {
        void this.trackCleanup(
          this.detachEmbed(att.parentSessionId, {
            embedId: att.embedId,
          }).then(() => undefined),
        );
        return {
          ok: false,
          code: "EMBED_REVOKED",
          message: "Embed token has expired.",
        };
      }

      const parent = this.host.getEmbedSessionRecord(att.parentSessionId);
      const child = this.host.getEmbedSessionRecord(att.childSessionId);
      if (
        runtime.authorized?.() === false ||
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
          message: "Embedded session graph invariant is violated.",
        };
      }

      att.lastActivityAt = nowMs;
      const nextExpiresAtMs = nowMs + this.limits.surfaceTokenTtlMs;
      att.surfaceToken = {
        kind: "scoped-token",
        tokenHash: att.surfaceToken.tokenHash,
        expiresAtMs: nextExpiresAtMs,
      };
      this.host.renewViewGrantsForEmbed?.(
        att.childSessionId,
        att.embedId,
        nextExpiresAtMs,
      );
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

  private projectSnapshot(
    runtime: AttachmentRuntimeState,
    snapshot: SessionBrowserSnapshot,
  ): EmbedEventsResponse["snapshot"] {
    return {
      ...snapshot,
      readOnly: runtime.attachment.readOnly || snapshot.readOnly,
      ...(runtime.retainedBundleCid
        ? { retainedBundleCid: runtime.retainedBundleCid }
        : {}),
    };
  }

  getAttachmentSnapshot(
    embedId: string,
  ): Pick<EmbedEventsResponse, "snapshot" | "seq"> | null {
    const runtime = this.runtimes.get(embedId);
    if (!runtime) return null;
    const child = runtime.attachment.childSessionId;
    const snapshot = this.host.getSessionBrowserSnapshot(child);
    if (!snapshot) return null;
    return {
      seq:
        (this.host.getEmbedSessionRecord(child)?.eventSeq ?? 0) +
        runtime.seqOffset,
      snapshot: this.projectSnapshot(runtime, snapshot),
    };
  }

  subscribeRetained(embedId: string, notify: () => void): () => void {
    const listeners = this.runtimes.get(embedId)?.retainedListeners;
    listeners?.add(notify);
    return () => {
      listeners?.delete(notify);
    };
  }
}

export function createEmbedKernelChannelHandler(options: {
  readonly manager: EmbedSessionManager;
  readonly callerSessionId: string;
  readonly authorized?: () => boolean;
  readonly resolveTarget: (
    spec: EmbedSessionTargetSpec,
    signal: AbortSignal,
  ) => Promise<ResolvedOpenTarget>;
}): KernelChannelHandler {
  const callerAccess: EmbedCallerAccess = {
    kind: "scoped-app",
    resolveTarget: options.resolveTarget,
  };

  return {
    requiredCapability: IPAB_EMBED_CAPABILITY,
    onOpen(endpoint: KernelChannelEndpoint): void {
      const scope = new AbortController();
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
            if (
              endpoint.closed ||
              scope.signal.aborted ||
              options.authorized?.() === false
            )
              throw new EmbedSessionError(
                "EMBED_REVOKED",
                "Embedding scope was revoked.",
              );
            let result: unknown;
            if (op === "open") {
              result = await options.manager.openEmbed(
                options.callerSessionId,
                reqPayload as EmbedSessionOpenRequest,
                callerAccess,
                scope.signal,
                options.authorized,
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
        scope.abort();
        for (const controller of pendingControllers) {
          controller.abort();
        }
        pendingControllers.clear();
        void options.manager
          .detachAllForParent(options.callerSessionId, {
            graceMs: 0,
            scope: scope.signal,
          })
          .catch(() => {});
      });
    },
  };
}
