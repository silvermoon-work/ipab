import type { HubOwnerUiSnapshot, HubUiMode } from "../hub-ui-html.js";
import type { HubPermission } from "../hub-protocol.js";

export type ViewId = "overview" | "requests" | "members" | "authority";

export interface HubUiBootstrapConfig {
  mode: HubUiMode;
  writable: boolean;
}

export interface HubHeadReceiptResponse {
  seq: number;
  headCid: string;
  authorityEpoch?: number;
}

export class HubApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HubApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function readCsrfToken(): string {
  const meta = document.querySelector('meta[name="ipab-csrf-token"]');
  return meta?.getAttribute("content") ?? "";
}

export function readBootstrapConfig(): HubUiBootstrapConfig {
  const el = document.getElementById("ipab-hub-ui-bootstrap");
  if (el?.textContent) {
    try {
      const parsed = JSON.parse(
        el.textContent,
      ) as Partial<HubUiBootstrapConfig>;
      return {
        mode:
          parsed.mode === "same-host-local"
            ? "same-host-local"
            : "remote-proxy",
        writable: Boolean(parsed.writable),
      };
    } catch {
      // Fall back to safe defaults if bootstrap JSON is missing or malformed.
    }
  }
  return { mode: "remote-proxy", writable: false };
}

export async function fetchHubSnapshot(): Promise<HubOwnerUiSnapshot> {
  const res = await fetch("/api/snapshot", { cache: "no-store" });
  if (!res.ok) {
    let code = "HTTP_ERROR";
    let message = `Snapshot HTTP ${res.status}`;
    try {
      const parsed = (await res.json()) as {
        error?: { code?: string; message?: string };
      };
      if (parsed.error?.code) code = parsed.error.code;
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      // Non-JSON response
    }
    throw new HubApiError(res.status, code, message);
  }
  return (await res.json()) as HubOwnerUiSnapshot;
}

export async function postHubApi<T>(
  path: string,
  payload: unknown,
  csrfToken: string,
): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-ipab-csrf-token": csrfToken,
    },
    body: JSON.stringify(payload),
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON response body
  }
  if (!res.ok) {
    const errRec =
      data &&
      typeof data === "object" &&
      "error" in data &&
      data.error &&
      typeof data.error === "object"
        ? (data.error as {
            code?: unknown;
            message?: unknown;
            details?: Record<string, unknown>;
          })
        : undefined;
    const code = typeof errRec?.code === "string" ? errRec.code : "ERROR";
    const message =
      typeof errRec?.message === "string"
        ? errRec.message
        : `Request failed (HTTP ${res.status})`;
    throw new HubApiError(res.status, code, message, errRec?.details);
  }
  return data as T;
}

export async function reviewJoinRequest(
  csrfToken: string,
  input:
    | {
        requestId: string;
        decision: "approve";
        permissions: HubPermission[];
      }
    | {
        requestId: string;
        decision: "reject";
      },
): Promise<HubHeadReceiptResponse | { ok: true }> {
  return postHubApi("/api/requests/review", input, csrfToken);
}

export async function mutateHubMember(
  csrfToken: string,
  input:
    | { op: "set"; publicKey: string; permissions: HubPermission[] }
    | { op: "remove"; publicKey: string },
): Promise<HubHeadReceiptResponse> {
  return postHubApi("/api/members/mutate", input, csrfToken);
}

export async function updateHubAuthority(
  csrfToken: string,
  input: {
    authorizedHubKeys: string[];
    expectedAuthorityEpoch: number;
  },
): Promise<HubHeadReceiptResponse & { authorityEpoch: number }> {
  return postHubApi("/api/authority/update", input, csrfToken);
}

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function shortKey(
  value: string | undefined,
  head = 10,
  tail = 6,
): string {
  if (!value) return "—";
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function fmtTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function fmtShortTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
}

export function fmtBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? String(val) : val.toFixed(2)} ${units[idx] ?? "B"}`;
}

export function fmtRelativeRemaining(expiresIso: string): {
  text: string;
  urgent: boolean;
} {
  const ms = Date.parse(expiresIso) - Date.now();
  if (!Number.isFinite(ms)) return { text: "—", urgent: false };
  if (ms <= 0) return { text: "Expired", urgent: true };
  const hours = Math.floor(ms / 3_600_000);
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (days > 0) return { text: `${days}d ${remHours}h left`, urgent: false };
  const mins = Math.floor((ms % 3_600_000) / 60_000);
  return { text: `${hours}h ${mins}m left`, urgent: hours < 24 };
}

export function isValidPubkeyShape(value: string): boolean {
  return /^[A-Za-z0-9_-]{42,44}$/.test(value.trim());
}

export function getInitials(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) return "?";
  const words = cleaned
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+/u, ""))
    .filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0] ?? "")[0] ?? "";
    const second = Array.from(words[1] ?? "")[0] ?? "";
    return `${first}${second}`.toUpperCase();
  }
  const single = words[0] ?? cleaned;
  return Array.from(single).slice(0, 2).join("").toUpperCase();
}
