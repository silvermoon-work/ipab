export const IPAB_ABI_VERSION = 1;
export const IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES = 1_048_576;

export const IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY =
  "shutdown-negotiation" as const;
export const IPAB_SHUTDOWN_REASON_MAX_CHARS = 1024;
export const IPAB_SHUTDOWN_CODE_MAX_CHARS = 64;
export const IPAB_SHUTDOWN_GRACE_MIN_MS = 500;
export const IPAB_SHUTDOWN_GRACE_MAX_MS = 30_000;

export const IPAB_BACKGROUND_RETENTION_CAPABILITY =
  "background-retention" as const;
export const IPAB_RETENTION_REASON_MAX_CHARS = 256;
export const IPAB_RETENTION_MIN_TTL_MS = 1_000;
export const IPAB_RETENTION_DEFAULT_TTL_MS = 1_800_000;
export const IPAB_RETENTION_MAX_TTL_MS = 86_400_000;

export type ShutdownRequestReason =
  | "user_close"
  | "idle_timeout"
  | "daemon_shutdown"
  | "embed_parent_cleanup"
  | "host_cancel"
  | "resource_pressure";

export type SessionRetentionOwner = "app" | "operator";
export type SessionBackgroundRetentionOwner = SessionRetentionOwner;

export interface SessionBackgroundRetention {
  readonly active: true;
  readonly reason: string;
  readonly owner: SessionRetentionOwner;
  readonly grantedAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly ttlMs: number;
}

export interface SetBackgroundRetentionParams {
  readonly reason: string;
  readonly ttlMs?: number;
}

export interface ShutdownRequest {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt: string;
  readonly signal: AbortSignal;
}

export type ShutdownDecision =
  | {
      readonly accepted: true;
      readonly reason?: string;
      readonly code?: string;
      readonly finalize?: () => Promise<void> | void;
    }
  | {
      readonly accepted: false;
      readonly reason: string;
      readonly code?: string;
    };

export type ShutdownRequestHandler = (
  request: ShutdownRequest,
) => Promise<ShutdownDecision | void> | ShutdownDecision | void;

export interface DirEntry {
  readonly name: string;
  readonly type: "file" | "directory";
  readonly cid: string;
  readonly size?: number;
}

export type VfsNode =
  | {
      readonly type: "file";
      readonly cid: string;
      readonly size?: number;
      readonly content: ReadableStream<Uint8Array>;
    }
  | {
      readonly type: "directory";
      readonly cid: string;
      readonly entries: readonly DirEntry[];
    };

export type OutputContent =
  ReadableStream<Uint8Array> | { readonly cid: string };

export type JsonRpcMessage = Readonly<Record<string, unknown>>;

export interface OpenChannelOptions {
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface IpabChannel {
  readonly channelId: string;
  /** Authoritative managed session ID, when supplied by the host. Never the channel ID or run ID. */
  readonly sessionId?: string;
  readonly name: string;
  readonly closed: boolean;
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(listener: (message: JsonRpcMessage) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface IpabAppContext {
  readonly abiVersion: number;
  readonly appCid: string;
  readonly capabilities: ReadonlySet<string>;

  get(
    target: string,
    path?: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VfsNode>;

  put(
    path: string,
    content: OutputContent,
    options?: { readonly signal?: AbortSignal },
  ): Promise<string>;

  openChannel(name: string, options?: OpenChannelOptions): Promise<IpabChannel>;
}

export interface OpenTargetDescriptor {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

export interface SaveOpenTargetParams {
  readonly cid: string;
  readonly expectCid: string;
}

export type SaveOpenTargetResult =
  | {
      readonly status: "saved";
      readonly uri: string;
      readonly cid: string;
      readonly previousCid: string;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
    };

export interface SaveOpenDraftParams {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly revision: number;
}

export interface OpenPendingDraftDescriptor {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly remoteCid: string;
  readonly updatedAt: string;
}

export interface SaveOpenDraftResult {
  readonly status: "saved";
  readonly draftPath: string;
}

export type OpenSessionReportStatus =
  | "open"
  | "finishing"
  | "finished"
  | "cancelled"
  | "closing"
  | "closed"
  | "aborted";

export interface OpenSessionReport {
  readonly sequence: number;
  readonly revision: number;
  readonly status: OpenSessionReportStatus;
  readonly inputCid: string;
  readonly confirmedCid?: string;
  readonly lastSavedRevision?: number | null;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly targetBaseCid?: string | null;
  readonly checkpoint?: {
    readonly bundleCid: string;
    readonly revision: number;
  };
  readonly outcome?:
    | {
        readonly status: "finished" | "closed";
        readonly bundleCid: string;
        readonly revision: number;
      }
    | { readonly status: "cancelled" | "closed" | "aborted" };
}

export interface IpabOpenSessionExtension {
  beginOpenSession(
    inputCid: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly supportedTypes?: readonly string[];
    },
  ): Promise<void>;
  cancelOpenSession(options?: { readonly signal?: AbortSignal }): Promise<void>;
  deriveBundle(
    inputCid: string,
    replacements: Readonly<Record<string, Uint8Array>>,
    options?: {
      readonly signal?: AbortSignal;
      readonly previewPath?: string;
      readonly removals?: readonly string[];
    },
  ): Promise<string>;
  submitBundleResult(
    cid: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  reportOpenSession?(
    report: OpenSessionReport,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  getOpenTarget?(options?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenTargetDescriptor | null>;
  saveOpenTarget?(
    params: SaveOpenTargetParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SaveOpenTargetResult>;
  saveOpenDraft?(
    params: SaveOpenDraftParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SaveOpenDraftResult>;
  getOpenDraft?(options?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenPendingDraftDescriptor | null>;
  clearOpenDraft?(options?: { readonly signal?: AbortSignal }): Promise<void>;
}

export interface IpabRawBlockExtension {
  readBlock(
    cid: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly maxBytes?: number;
    },
  ): Promise<Uint8Array>;
}

export interface IpabShutdownNegotiationExtension {
  onShutdownRequest(handler: ShutdownRequestHandler): () => void;
}

export interface IpabBackgroundRetentionExtension {
  setBackgroundRetention(
    params: SetBackgroundRetentionParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SessionBackgroundRetention>;
  releaseBackgroundRetention(options?: {
    readonly signal?: AbortSignal;
  }): Promise<void>;
}

export type IpabAbiErrorCode =
  | "ABI_UNSUPPORTED"
  | "CHANNEL_UNSUPPORTED"
  | "CHANNEL_FORBIDDEN"
  | "CHANNEL_ALREADY_OPEN"
  | "CHANNEL_CLOSED"
  | "CHANNEL_PAYLOAD_INVALID"
  | "CHANNEL_BACKPRESSURE"
  | "OPERATION_ABORTED"
  | "OPERATION_FAILED";

export class IpabAbiError extends Error {
  readonly code: IpabAbiErrorCode;

  constructor(code: IpabAbiErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IpabAbiError";
    this.code = code;
  }
}
