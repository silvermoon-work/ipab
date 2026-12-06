import { useState } from "react";
import { Check, Clock, Inbox, Search, X } from "lucide-react";
import type { HubOwnerUiSnapshot } from "../../hub-ui-html.js";
import type { HubPermission } from "../../hub-protocol.js";
import {
  HubApiError,
  fmtRelativeRemaining,
  fmtTime,
  getInitials,
  reviewJoinRequest,
  type ViewId,
} from "../api.js";
import type { ToastTone } from "../components/ToastStack.js";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Input,
  MonoValue,
  SelectField,
} from "../components/ui/primitives.js";

const PERM_OPTIONS = [
  { value: "rw", label: "Read + Write" },
  { value: "ro", label: "Read only" },
] as const;

export function RequestsView({
  snapshot,
  csrfToken,
  filter,
  onFilterChange,
  onNavigate,
  onCopied,
  onToast,
  onRefresh,
  onOverlayOpenChange,
}: {
  snapshot: HubOwnerUiSnapshot;
  csrfToken: string;
  filter: string;
  onFilterChange: (next: string) => void;
  onNavigate: (view: ViewId) => void;
  onCopied: (label: string, ok: boolean) => void;
  onToast: (message: string, tone: ToastTone) => void;
  onRefresh: () => Promise<void>;
  onOverlayOpenChange: (open: boolean) => void;
}) {
  const [permChoice, setPermChoice] = useState<Record<string, "rw" | "ro">>({});
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [confirmRejectIds, setConfirmRejectIds] = useState<
    Record<string, boolean>
  >({});

  const q = filter.trim().toLowerCase();
  const filtered = snapshot.requests.items.filter((item) => {
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      (item.note ?? "").toLowerCase().includes(q) ||
      item.publicKey.toLowerCase().includes(q)
    );
  });

  const handleApprove = async (requestId: string, applicantName: string) => {
    setBusyIds((prev) => ({ ...prev, [requestId]: true }));
    const chosen = permChoice[requestId] ?? "rw";
    const permissions: HubPermission[] =
      chosen === "ro" ? ["read"] : ["read", "write"];
    try {
      const receipt = await reviewJoinRequest(csrfToken, {
        requestId,
        decision: "approve",
        permissions,
      });
      const seqSuffix = "seq" in receipt ? ` (seq #${receipt.seq})` : "";
      onToast(`Approved ${applicantName}${seqSuffix}.`, "ok");
    } catch (cause) {
      if (cause instanceof HubApiError && cause.code === "REQUEST_NOT_FOUND") {
        onToast(
          "Request was already handled or expired; refreshing queue.",
          "info",
        );
      } else {
        onToast(cause instanceof Error ? cause.message : String(cause), "err");
      }
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
      await onRefresh();
    }
  };

  const handleReject = async (requestId: string, applicantName: string) => {
    setBusyIds((prev) => ({ ...prev, [requestId]: true }));
    setConfirmRejectIds((prev) => {
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    try {
      await reviewJoinRequest(csrfToken, {
        requestId,
        decision: "reject",
      });
      onToast(`Rejected join request from ${applicantName}.`, "info");
    } catch (cause) {
      if (cause instanceof HubApiError && cause.code === "REQUEST_NOT_FOUND") {
        onToast(
          "Request was already handled or expired; refreshing queue.",
          "info",
        );
      } else {
        onToast(cause instanceof Error ? cause.message : String(cause), "err");
      }
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
      await onRefresh();
    }
  };

  const highWater =
    snapshot.requests.pendingCount >=
    snapshot.requests.maxPendingRequests * 0.9;
  const warnWater =
    snapshot.requests.pendingCount >=
    snapshot.requests.maxPendingRequests * 0.75;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200/80 pb-4 dark:border-slate-800">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
            Join Requests
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Review pending membership applications submitted via{" "}
            <code className="font-mono">ipab swarm join</code>.
          </p>
        </div>
        <Badge tone={highWater ? "danger" : warnWater ? "warning" : "info"}>
          {snapshot.requests.pendingCount} /{" "}
          {snapshot.requests.maxPendingRequests} pending
        </Badge>
      </div>

      <Card>
        {!snapshot.requests.available ? (
          <CardContent className="flex items-center gap-3 py-8 text-sm text-slate-500 dark:text-slate-400">
            <Inbox className="h-5 w-5 shrink-0 text-slate-400" />
            <span>
              {snapshot.requests.reason ??
                "Join requests require Swarm Owner identity."}
            </span>
          </CardContent>
        ) : (
          <>
            <div className="border-b border-slate-100 p-4 dark:border-slate-800/80">
              <div className="relative max-w-md">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <Input
                  id="view-search"
                  type="search"
                  className="pl-9"
                  placeholder="Filter by applicant name, note, or public key…"
                  value={filter}
                  onChange={(e) => {
                    onFilterChange(e.target.value);
                  }}
                />
              </div>
            </div>

            {filtered.length === 0 ? (
              <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
                <div className="inline-flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-400 dark:bg-slate-800">
                  <Inbox className="h-5 w-5" />
                </div>
                <div className="space-y-1">
                  <p className="m-0 text-sm font-medium text-slate-800 dark:text-slate-200">
                    {snapshot.requests.items.length === 0
                      ? "No pending join requests"
                      : "No matching join requests"}
                  </p>
                  <p className="m-0 text-xs text-slate-500 dark:text-slate-400">
                    {snapshot.requests.items.length === 0
                      ? "Share an invite command from Overview when you want new devices or collaborators to join."
                      : "Try clearing or adjusting your search query."}
                  </p>
                </div>
                {snapshot.requests.items.length === 0 ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      onNavigate("overview");
                    }}
                  >
                    Copy invite command in Overview
                  </Button>
                ) : null}
              </CardContent>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200/80 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                      <th className="px-5 py-2.5">Applicant</th>
                      <th className="px-4 py-2.5">Public Key</th>
                      <th className="px-4 py-2.5">Submitted / Expires</th>
                      <th className="px-4 py-2.5">Grant Permission</th>
                      <th className="px-5 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {filtered.map((req) => {
                      const rem = fmtRelativeRemaining(req.expiresAt);
                      const isBusy = Boolean(busyIds[req.requestId]);
                      const isConfirmingReject = Boolean(
                        confirmRejectIds[req.requestId],
                      );
                      const chosenPerm = permChoice[req.requestId] ?? "rw";

                      return (
                        <tr
                          key={req.requestId}
                          className="transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                        >
                          <td className="px-5 py-3.5 align-top">
                            <div className="flex items-start gap-3">
                              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-blue-200/80 bg-blue-50 text-xs font-semibold text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/70 dark:text-blue-300">
                                {getInitials(req.name)}
                              </span>
                              <div className="min-w-0">
                                <div className="text-sm font-medium break-words text-slate-900 dark:text-slate-100">
                                  {req.name}
                                </div>
                                {req.note ? (
                                  <div className="mt-0.5 text-xs break-words text-slate-500 dark:text-slate-400">
                                    {req.note}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3.5 align-top">
                            <MonoValue
                              value={req.publicKey}
                              label="Applicant public key"
                              onCopied={onCopied}
                              head={10}
                              tail={6}
                              pill
                            />
                          </td>
                          <td className="px-4 py-3.5 align-top whitespace-nowrap">
                            <div className="text-xs tabular-nums text-slate-700 dark:text-slate-300">
                              {fmtTime(req.createdAt)}
                            </div>
                            <div className="mt-1">
                              <Badge
                                tone={rem.urgent ? "warning" : "muted"}
                                size="xs"
                              >
                                <Clock className="h-3 w-3" />
                                <span>{rem.text}</span>
                              </Badge>
                            </div>
                          </td>
                          <td className="px-4 py-3.5 align-top">
                            <SelectField
                              ariaLabel={`Permission for ${req.name}`}
                              value={chosenPerm}
                              disabled={!snapshot.session.writable || isBusy}
                              options={PERM_OPTIONS}
                              onOpenChange={onOverlayOpenChange}
                              onValueChange={(next) => {
                                setPermChoice((prev) => ({
                                  ...prev,
                                  [req.requestId]: next === "ro" ? "ro" : "rw",
                                }));
                              }}
                            />
                          </td>
                          <td className="px-5 py-3.5 align-top">
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {!snapshot.session.writable ? (
                                <Badge tone="muted" size="xs">
                                  Read-only
                                </Badge>
                              ) : isBusy ? (
                                <Badge tone="info" size="xs">
                                  Saving…
                                </Badge>
                              ) : isConfirmingReject ? (
                                <>
                                  <Button
                                    variant="destructive"
                                    size="sm"
                                    onClick={() => {
                                      void handleReject(
                                        req.requestId,
                                        req.name,
                                      );
                                    }}
                                  >
                                    Confirm Reject
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                      setConfirmRejectIds((prev) => {
                                        const next = { ...prev };
                                        delete next[req.requestId];
                                        return next;
                                      });
                                    }}
                                  >
                                    Cancel
                                  </Button>
                                </>
                              ) : (
                                <>
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    onClick={() => {
                                      void handleApprove(
                                        req.requestId,
                                        req.name,
                                      );
                                    }}
                                  >
                                    <Check className="h-3.5 w-3.5" />
                                    <span>Approve</span>
                                  </Button>
                                  <Button
                                    variant="destructive-outline"
                                    size="sm"
                                    onClick={() => {
                                      setConfirmRejectIds((prev) => ({
                                        ...prev,
                                        [req.requestId]: true,
                                      }));
                                    }}
                                  >
                                    <X className="h-3.5 w-3.5" />
                                    <span>Reject</span>
                                  </Button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
