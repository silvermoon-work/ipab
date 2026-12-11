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

export interface RenderHubOwnerUiHtmlOptions {
  csrfToken: string;
  scriptNonce: string;
  mode: HubUiMode;
  writable: boolean;
}

export function redactHubUiText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join("[redacted]");
    }
  }
  sanitized = sanitized.replace(
    /IPAB-Ed25519\s+(?:[a-zA-Z]+=(?:"[^"]*"|\\"(?:\\.|[^"\\])*\\")(?:\s*,\s*)?)+/gi,
    "IPAB-Ed25519 [redacted]",
  );
  sanitized = sanitized.replace(
    /IPAB-Ed25519\s+(?!\[redacted\])[^\r\n{}]+/gi,
    "IPAB-Ed25519 [redacted]",
  );
  sanitized = sanitized.replace(
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    "Bearer [redacted]",
  );
  sanitized = sanitized.replace(
    /("privateKey"\s*:\s*")[^"]+(")/gi,
    "$1[redacted]$2",
  );
  sanitized = sanitized.replace(
    /("privatePkcs8"\s*:\s*")[^"]+(")/gi,
    "$1[redacted]$2",
  );
  return sanitized.slice(0, 2048);
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializeSafeBootstrapJson(data: {
  mode: HubUiMode;
  writable: boolean;
}): string {
  return JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function renderHubOwnerUiHtml(
  options: RenderHubOwnerUiHtmlOptions,
): string {
  const modeLabel =
    options.mode === "same-host-local" ? "Local Hub" : "Remote Proxy";
  const accessLabel = options.writable ? "Writable" : "Read-only";
  const bootstrapJson = serializeSafeBootstrapJson({
    mode: options.mode,
    writable: options.writable,
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="ipab-csrf-token" content="${escapeHtmlAttr(options.csrfToken)}">
<title>IPAB Hub Owner</title>
<link rel="stylesheet" href="/assets/hub-ui.css">
</head>
<body>
<div id="root"><div style="font-family:system-ui,-apple-system,sans-serif;padding:24px;color:#475569;font-size:14px">Loading IPAB Hub Owner (${escapeHtmlAttr(modeLabel)} · ${escapeHtmlAttr(accessLabel)})…</div></div>
<script id="ipab-hub-ui-bootstrap" type="application/json">${bootstrapJson}</script>
<script nonce="${escapeHtmlAttr(options.scriptNonce)}" type="module" src="/assets/hub-ui.js"></script>
</body>
</html>`;
}
