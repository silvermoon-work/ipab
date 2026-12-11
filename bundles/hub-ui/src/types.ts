import type {
  HubInfoResponse,
  HubMemberSummary,
  HubPendingRequest,
} from "@ipab/hub-protocol";

export type HubUiMode = "remote-proxy" | "same-host-local";

export type HubUiReadOnlyReason =
  "read-only-flag" | "not-owner" | "trust-verification-failed" | null;

export type HubUiChangeKind = "fs" | "membership" | "profiles" | "authority";

export interface HubUiHistoryEntry {
  seq: number;
  snapshotCid: string;
  updatedAt: string;
  fsRootCid: string;
  membershipCid: string;
  profilesCid: string;
  authorityCid: string;
  changes: HubUiChangeKind[];
  current: boolean;
}

export interface HubUiAuthorityKeyEntry {
  publicKey: string;
  active: boolean;
  role?: "primary" | "standby";
  syncLagSeq?: number | null;
  health?: "ok" | "lagging" | "unreachable" | "unknown";
}

export interface HubUiTrustStatus {
  verified: boolean;
  errorCode?: string;
  reason?: string;
  headSignatureValid: boolean;
  authoritySignatureValid: boolean;
  hubKeyAuthorized: boolean;
  signedAtFresh: boolean;
  verifiedAt: string;
}

export interface HubUiStorageTelemetry {
  available: boolean;
  scope: "same-host-local" | "remote-only";
  hubDir?: string;
  blockCount?: number;
  totalBytes?: number;
  maxHistory?: number;
  note: string;
}

export interface HubUiPolicyBaseline {
  source: "default-baseline";
  maxPendingRequests: number;
  requestTtlMs: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  maxJoinRequestBodyBytes: number;
  note: string;
}

export interface HubUiInvites {
  joinCommand: string;
  connectCommand: string;
}

export interface HubOwnerUiMemberRow extends HubMemberSummary {
  isOwner: boolean;
  immutable: boolean;
}

export interface HubOwnerUiSnapshot {
  v: 1;
  fetchedAt: string;
  mode: HubUiMode;
  target: {
    hubUrl: string;
    expectedOwner: string;
    source: "static" | "swarm-config" | "variable-service";
    alias?: string;
  };
  session: {
    localPublicKey: string;
    isOwner: boolean;
    readOnlyFlag: boolean;
    writable: boolean;
    readOnlyReason: HubUiReadOnlyReason;
    readOnlyMessage?: string;
  };
  trust: HubUiTrustStatus;
  info?: HubInfoResponse & { capabilities?: Record<string, unknown> };
  pointers?: {
    headCid: string;
    snapshotCid: string;
    fsRootCid: string;
    membershipCid: string;
    profilesCid: string;
    authorityCid: string;
    updatedAt: string;
  };
  authority?: {
    authorityEpoch: number;
    updatedAt: string;
    authorityCid: string;
    authorizedHubKeys: string[];
    keys: HubUiAuthorityKeyEntry[];
  };
  history: HubUiHistoryEntry[];
  historyWindow: {
    observedCount: number;
    configuredMax: number | null;
    defaultMax: number;
    source: "same-host-local" | "default-baseline";
  };
  requests: {
    available: boolean;
    reason?: string;
    items: HubPendingRequest[];
    pendingCount: number;
    maxPendingRequests: number;
  };
  members: {
    available: boolean;
    reason?: string;
    items: HubOwnerUiMemberRow[];
    totalCount: number;
    rwCount: number;
    roCount: number;
  };
  storage: HubUiStorageTelemetry;
  policy: HubUiPolicyBaseline;
  invites: HubUiInvites;
  upstreamError?: {
    status: number;
    code: string;
    message: string;
  };
}
