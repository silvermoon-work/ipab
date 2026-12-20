import {
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_RETENTION_DEFAULT_TTL_MS,
  IPAB_RETENTION_MAX_TTL_MS,
  IPAB_RETENTION_MIN_TTL_MS,
  IPAB_RETENTION_REASON_MAX_CHARS,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
  type IpabAbiErrorCode,
  type JsonRpcMessage,
  type SessionBackgroundRetention,
  type SessionBackgroundRetentionOwner,
  type SessionRetentionOwner,
  type ShutdownRequestReason,
} from "./types.js";

export {
  IpabAbiError,
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  IPAB_RETENTION_DEFAULT_TTL_MS,
  IPAB_RETENTION_MAX_TTL_MS,
  IPAB_RETENTION_MIN_TTL_MS,
  IPAB_RETENTION_REASON_MAX_CHARS,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  type SessionBackgroundRetention,
  type SessionBackgroundRetentionOwner,
  type SessionRetentionOwner,
};

export const IPAB_CHANNEL_MAX_IN_FLIGHT = 64;
export const IPAB_CHANNEL_PRE_LISTENER_BUFFER = 64;
export const IPAB_CHANNEL_NAME_PATTERN =
  /^(?=.{1,64}$)[a-z][a-z0-9._-]*(?:\/v[1-9][0-9]*)?$/;
export const IPAB_MCP_CHANNEL_NAME = "ipab.mcp" as const;
export const IPAB_STATIC_CHANNEL_NAME = "ipab.static" as const;
export const IPAB_EMBED_CHANNEL_NAME = "ipab.embed/v1" as const;
export const IPAB_WEB_CHANNEL_NAME = "ipab.web/v1" as const;
export const IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS = 128;
export const IPAB_RETENTION_REQUEST_ID_MAX_CHARS = 128;
export const IPAB_SHUTDOWN_CODE_PATTERN = /^[A-Za-z0-9._-]+$/;
export const IPAB_CAPABILITY_DECLARATION_VERSION = 1 as const;
export const IPAB_CAPABILITY_DECLARATION_MAX_BYTES = 16_384;
export const IPAB_CAPABILITY_MAX_COUNT = 64;
export const IPAB_CAPABILITY_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

export interface AppCapabilityManifest {
  readonly version: 1;
  readonly capabilities: readonly string[];
}

const textEncoder = new TextEncoder();

export const SHUTDOWN_REQUEST_REASONS: ReadonlySet<string> =
  new Set<ShutdownRequestReason>([
    "user_close",
    "idle_timeout",
    "daemon_shutdown",
    "embed_parent_cleanup",
    "host_cancel",
    "resource_pressure",
  ]);

export const SESSION_RETENTION_OWNERS: ReadonlySet<string> =
  new Set<SessionRetentionOwner>(["app", "operator"]);

const SESSION_BACKGROUND_RETENTION_KEYS: ReadonlySet<string> = new Set([
  "active",
  "reason",
  "owner",
  "grantedAt",
  "updatedAt",
  "expiresAt",
  "ttlMs",
]);

export type ShutdownResponseDecision = "accepted" | "rejected" | "unhandled";

const SHUTDOWN_RESPONSE_DECISIONS: ReadonlySet<string> =
  new Set<ShutdownResponseDecision>(["accepted", "rejected", "unhandled"]);

const IPAB_ABI_ERROR_CODES: ReadonlySet<string> = new Set<IpabAbiErrorCode>([
  "ABI_UNSUPPORTED",
  "CHANNEL_UNSUPPORTED",
  "CHANNEL_FORBIDDEN",
  "CHANNEL_ALREADY_OPEN",
  "CHANNEL_CLOSED",
  "CHANNEL_PAYLOAD_INVALID",
  "CHANNEL_BACKPRESSURE",
  "OPERATION_ABORTED",
  "OPERATION_FAILED",
]);

export interface RpcRequestFrame {
  readonly version: 1;
  readonly kind: "rpc.request";
  readonly id: number;
  readonly operation: string;
  readonly args: unknown;
}

export interface RpcReplyFrame {
  readonly version: 1;
  readonly kind: "rpc.reply";
  readonly id: number;
  readonly result?: unknown;
  readonly error?: string;
  readonly errorCode?: string;
  readonly errorDetails?: Record<string, unknown>;
}

export interface ChannelMessageFrame {
  readonly version: 1;
  readonly kind: "channel.message";
  readonly channelId: string;
  readonly payload: JsonRpcMessage;
}

export interface ChannelCloseFrame {
  readonly version: 1;
  readonly kind: "channel.close";
  readonly channelId: string;
  readonly reason?: string;
}

export interface ShutdownRequestFrame {
  readonly version: 1;
  readonly kind: "lifecycle.shutdown.request";
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt: string;
}

export interface ShutdownCancelFrame {
  readonly version: 1;
  readonly kind: "lifecycle.shutdown.cancel";
  readonly requestId: string;
}

export interface ShutdownResponseFrame {
  readonly version: 1;
  readonly kind: "lifecycle.shutdown.response";
  readonly requestId: string;
  readonly decision: ShutdownResponseDecision;
  readonly reason?: string;
  readonly code?: string;
}

export interface RetentionSetFrame {
  readonly version: 1;
  readonly kind: "lifecycle.retention.set";
  readonly requestId: string;
  readonly reason: string;
  readonly ttlMs?: number;
}

export type RetentionSetRequestFrame = RetentionSetFrame;

export interface RetentionReleaseFrame {
  readonly version: 1;
  readonly kind: "lifecycle.retention.release";
  readonly requestId: string;
}

export type RetentionReleaseRequestFrame = RetentionReleaseFrame;

export interface RetentionResponseFrame {
  readonly version: 1;
  readonly kind: "lifecycle.retention.response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly retention?: SessionBackgroundRetention | null;
  readonly error?: string;
  readonly code?: string;
}

export interface KernelHandshakeRequest {
  readonly clientAbiVersion: number;
  readonly clientCapabilities?: readonly string[];
}

export interface KernelHandshakeResult {
  readonly abiVersion: 1;
  readonly appCid: string;
  readonly capabilities: readonly string[];
}

export interface KernelChannelEndpoint {
  readonly channelId: string;
  readonly name: string;
  readonly closed: boolean;
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(listener: (message: JsonRpcMessage) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface KernelChannelHandler {
  readonly maxFrameBytes?: number;
  readonly requiredCapability?: string;
  onOpen(
    endpoint: KernelChannelEndpoint,
    context: {
      readonly appCid: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
      readonly signal: AbortSignal;
    },
  ): Promise<void> | void;
}

export function isValidChannelName(name: string): boolean {
  return IPAB_CHANNEL_NAME_PATTERN.test(name);
}

export function isReservedIpabChannel(name: string): boolean {
  return name.startsWith("ipab.");
}

export function isIpabAbiErrorCode(value: unknown): value is IpabAbiErrorCode {
  return typeof value === "string" && IPAB_ABI_ERROR_CODES.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateJsonValue(value: unknown, seen: Set<object>): void {
  if (value === null) return;

  switch (typeof value) {
    case "boolean":
    case "string":
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new IpabAbiError(
          "CHANNEL_PAYLOAD_INVALID",
          "Channel payload must not contain non-finite numbers.",
        );
      }
      return;
    case "undefined":
    case "function":
    case "symbol":
    case "bigint":
      throw new IpabAbiError(
        "CHANNEL_PAYLOAD_INVALID",
        `Channel payload contains non-JSON value of type ${typeof value}.`,
      );
    case "object": {
      if (seen.has(value)) {
        throw new IpabAbiError(
          "CHANNEL_PAYLOAD_INVALID",
          "Channel payload must not contain circular references.",
        );
      }

      if (Array.isArray(value)) {
        seen.add(value);
        for (let i = 0; i < value.length; i += 1) {
          if (!(i in value)) {
            throw new IpabAbiError(
              "CHANNEL_PAYLOAD_INVALID",
              "Channel payload must not contain sparse arrays.",
            );
          }
          validateJsonValue(value[i], seen);
        }
        seen.delete(value);
        return;
      }

      if (!isPlainObject(value)) {
        throw new IpabAbiError(
          "CHANNEL_PAYLOAD_INVALID",
          "Channel payload must contain only plain JSON objects.",
        );
      }

      if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new IpabAbiError(
          "CHANNEL_PAYLOAD_INVALID",
          "Channel payload must not contain symbol keys.",
        );
      }

      seen.add(value);
      for (const key of Object.keys(value)) {
        validateJsonValue(value[key], seen);
      }
      seen.delete(value);
      return;
    }
  }
}

export function validateChannelPayload(
  message: unknown,
  maxFrameBytes: number = IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
): { readonly message: JsonRpcMessage; readonly byteLength: number } {
  if (
    !Number.isSafeInteger(maxFrameBytes) ||
    maxFrameBytes <= 0 ||
    maxFrameBytes > IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES
  ) {
    throw new IpabAbiError(
      "CHANNEL_PAYLOAD_INVALID",
      `maxFrameBytes must be a positive integer <= ${String(IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES)}.`,
    );
  }

  if (!isPlainObject(message)) {
    throw new IpabAbiError(
      "CHANNEL_PAYLOAD_INVALID",
      "Channel payload must be a plain JSON object.",
    );
  }

  validateJsonValue(message, new Set<object>());

  const serialized = JSON.stringify(message);
  const byteLength = textEncoder.encode(serialized).byteLength;

  if (byteLength > maxFrameBytes) {
    throw new IpabAbiError(
      "CHANNEL_PAYLOAD_INVALID",
      `Channel payload size (${String(byteLength)} bytes) exceeds maximum frame size (${String(maxFrameBytes)} bytes).`,
    );
  }

  return {
    message,
    byteLength,
  };
}

export interface IpabWebChannelMetadata {
  readonly port: number;
}

export function isIpabWebChannelMetadata(
  value: unknown,
): value is IpabWebChannelMetadata {
  if (!isPlainObject(value)) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  const ownNames = Object.getOwnPropertyNames(value);
  if (ownNames.length !== 1 || ownNames[0] !== "port") return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "port") return false;
  const port = value.port;
  return (
    typeof port === "number" &&
    Number.isSafeInteger(port) &&
    port >= 1 &&
    port <= 65535
  );
}

export function isRpcRequestFrame(value: unknown): value is RpcRequestFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "rpc.request" &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    value.id > 0 &&
    typeof value.operation === "string" &&
    value.operation.length > 0 &&
    value.operation.length <= 32
  );
}

export function isRpcReplyFrame(value: unknown): value is RpcReplyFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "rpc.reply" &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    value.id > 0 &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.errorCode === undefined || typeof value.errorCode === "string")
  );
}

export function isChannelMessageFrame(
  value: unknown,
): value is ChannelMessageFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "channel.message" &&
    typeof value.channelId === "string" &&
    value.channelId.length > 0 &&
    isPlainObject(value.payload)
  );
}

export function isChannelCloseFrame(
  value: unknown,
): value is ChannelCloseFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "channel.close" &&
    typeof value.channelId === "string" &&
    value.channelId.length > 0 &&
    (value.reason === undefined || typeof value.reason === "string")
  );
}

function isValidShutdownRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS
  );
}

export function isShutdownRequestReason(
  value: unknown,
): value is ShutdownRequestReason {
  return typeof value === "string" && SHUTDOWN_REQUEST_REASONS.has(value);
}

export function sanitizeShutdownReason(reason: unknown): string | undefined {
  if (typeof reason !== "string") return undefined;
  const trimmed = reason.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= IPAB_SHUTDOWN_REASON_MAX_CHARS
    ? trimmed
    : trimmed.slice(0, IPAB_SHUTDOWN_REASON_MAX_CHARS);
}

export function sanitizeShutdownCode(code: unknown): string | undefined {
  if (typeof code !== "string") return undefined;
  const filtered = code
    .replace(/[^A-Za-z0-9._-]+/g, "")
    .slice(0, IPAB_SHUTDOWN_CODE_MAX_CHARS);
  return filtered.length > 0 ? filtered : undefined;
}

export function isShutdownRequestFrame(
  value: unknown,
): value is ShutdownRequestFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "lifecycle.shutdown.request" &&
    isValidShutdownRequestId(value.requestId) &&
    isShutdownRequestReason(value.reason) &&
    typeof value.graceMs === "number" &&
    Number.isSafeInteger(value.graceMs) &&
    value.graceMs >= IPAB_SHUTDOWN_GRACE_MIN_MS &&
    value.graceMs <= IPAB_SHUTDOWN_GRACE_MAX_MS &&
    typeof value.requestedAt === "string" &&
    value.requestedAt.trim().length > 0
  );
}

export function isShutdownCancelFrame(
  value: unknown,
): value is ShutdownCancelFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "lifecycle.shutdown.cancel" &&
    isValidShutdownRequestId(value.requestId)
  );
}

export function parseAppCapabilityDeclaration(
  value: unknown,
): AppCapabilityManifest {
  if (!isPlainObject(value)) {
    throw new IpabAbiError(
      "OPERATION_FAILED",
      "Capability declaration must be a JSON object.",
    );
  }
  const keys = Object.keys(value);
  if (
    keys.some((key) => key !== "version" && key !== "capabilities") ||
    !Object.hasOwn(value, "version") ||
    !Object.hasOwn(value, "capabilities")
  ) {
    throw new IpabAbiError(
      "OPERATION_FAILED",
      "Capability declaration must contain only version and capabilities fields.",
    );
  }
  if (value.version !== IPAB_CAPABILITY_DECLARATION_VERSION) {
    throw new IpabAbiError(
      "OPERATION_FAILED",
      `Unsupported capability declaration version: ${String(value.version)}.`,
    );
  }
  if (
    !Array.isArray(value.capabilities) ||
    value.capabilities.length > IPAB_CAPABILITY_MAX_COUNT
  ) {
    throw new IpabAbiError(
      "OPERATION_FAILED",
      "Capability declaration capabilities must be an array within bounds.",
    );
  }
  const seen = new Set<string>();
  const capabilities: string[] = [];
  for (const item of value.capabilities) {
    if (
      typeof item !== "string" ||
      !IPAB_CAPABILITY_NAME_PATTERN.test(item) ||
      seen.has(item)
    ) {
      throw new IpabAbiError(
        "OPERATION_FAILED",
        `Invalid or duplicate capability name: ${String(item)}.`,
      );
    }
    seen.add(item);
    capabilities.push(item);
  }
  return Object.freeze({
    version: IPAB_CAPABILITY_DECLARATION_VERSION,
    capabilities: Object.freeze(capabilities),
  });
}

export function isShutdownResponseFrame(
  value: unknown,
): value is ShutdownResponseFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "lifecycle.shutdown.response" &&
    isValidShutdownRequestId(value.requestId) &&
    typeof value.decision === "string" &&
    SHUTDOWN_RESPONSE_DECISIONS.has(value.decision) &&
    (value.reason === undefined ||
      (typeof value.reason === "string" &&
        value.reason.length <= IPAB_SHUTDOWN_REASON_MAX_CHARS)) &&
    (value.code === undefined ||
      (typeof value.code === "string" &&
        value.code.length > 0 &&
        value.code.length <= IPAB_SHUTDOWN_CODE_MAX_CHARS &&
        IPAB_SHUTDOWN_CODE_PATTERN.test(value.code)))
  );
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isValidRetentionRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= IPAB_RETENTION_REQUEST_ID_MAX_CHARS &&
    !hasControlCharacters(value)
  );
}

function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !hasControlCharacters(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

export function isSessionRetentionOwner(
  value: unknown,
): value is SessionRetentionOwner {
  return typeof value === "string" && SESSION_RETENTION_OWNERS.has(value);
}

export function isValidRetentionReason(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= IPAB_RETENTION_REASON_MAX_CHARS &&
    value.trim().length > 0 &&
    !hasControlCharacters(value)
  );
}

export function isValidRetentionTtlMs(
  value: unknown,
  maxTtlMs: number = IPAB_RETENTION_MAX_TTL_MS,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    typeof maxTtlMs === "number" &&
    Number.isSafeInteger(maxTtlMs) &&
    maxTtlMs >= IPAB_RETENTION_MIN_TTL_MS &&
    value >= IPAB_RETENTION_MIN_TTL_MS &&
    value <= maxTtlMs
  );
}

export function isSessionBackgroundRetention(
  value: unknown,
  maxTtlMs: number = IPAB_RETENTION_MAX_TTL_MS,
): value is SessionBackgroundRetention {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!SESSION_BACKGROUND_RETENTION_KEYS.has(key)) {
      return false;
    }
  }
  return (
    value.active === true &&
    isValidRetentionReason(value.reason) &&
    isSessionRetentionOwner(value.owner) &&
    isValidIsoTimestamp(value.grantedAt) &&
    isValidIsoTimestamp(value.updatedAt) &&
    isValidIsoTimestamp(value.expiresAt) &&
    isValidRetentionTtlMs(value.ttlMs, maxTtlMs)
  );
}

export function isRetentionSetFrame(
  value: unknown,
  maxTtlMs: number = IPAB_RETENTION_MAX_TTL_MS,
): value is RetentionSetFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "lifecycle.retention.set" &&
    isValidRetentionRequestId(value.requestId) &&
    isValidRetentionReason(value.reason) &&
    (value.ttlMs === undefined || isValidRetentionTtlMs(value.ttlMs, maxTtlMs))
  );
}

export const isRetentionSetRequestFrame = isRetentionSetFrame;

export function isRetentionReleaseFrame(
  value: unknown,
): value is RetentionReleaseFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "lifecycle.retention.release" &&
    isValidRetentionRequestId(value.requestId)
  );
}

export const isRetentionReleaseRequestFrame = isRetentionReleaseFrame;

export function isRetentionResponseFrame(
  value: unknown,
  maxTtlMs: number = IPAB_RETENTION_MAX_TTL_MS,
): value is RetentionResponseFrame {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    value.kind === "lifecycle.retention.response" &&
    isValidRetentionRequestId(value.requestId) &&
    typeof value.ok === "boolean" &&
    (value.retention === undefined ||
      value.retention === null ||
      isSessionBackgroundRetention(value.retention, maxTtlMs)) &&
    (value.error === undefined ||
      (typeof value.error === "string" &&
        value.error.length <= IPAB_SHUTDOWN_REASON_MAX_CHARS)) &&
    (value.code === undefined ||
      (typeof value.code === "string" &&
        value.code.length > 0 &&
        value.code.length <= IPAB_SHUTDOWN_CODE_MAX_CHARS &&
        IPAB_SHUTDOWN_CODE_PATTERN.test(value.code)))
  );
}
