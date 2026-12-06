import { useState, type FormEvent } from "react";
import { Crown, Lock, Search, Trash2, UserPlus, Users } from "lucide-react";
import type {
  HubOwnerUiMemberRow,
  HubOwnerUiSnapshot,
} from "../../hub-ui-html.js";
import { getInitials, isValidPubkeyShape, mutateHubMember } from "../api.js";
import type { ConfirmDialogRequest } from "../components/ConfirmDialog.js";
import type { ToastTone } from "../components/ToastStack.js";
import {
  Badge,
  Button,
  Card,
  CardContent,
  DialogModal,
  Input,
  MonoValue,
  SelectField,
} from "../components/ui/primitives.js";

const PERM_FILTER_OPTIONS = [
  { value: "all", label: "All permissions" },
  { value: "rw", label: "Read + Write" },
  { value: "ro", label: "Read only" },
] as const;

const MEMBER_PERM_OPTIONS = [
  { value: "rw", label: "Read + Write" },
  { value: "ro", label: "Read only" },
] as const;

export function MembersView({
  snapshot,
  csrfToken,
  filter,
  onFilterChange,
  onCopied,
  onToast,
  onRefresh,
  onConfirm,
  onOverlayOpenChange,
}: {
  snapshot: HubOwnerUiSnapshot;
  csrfToken: string;
  filter: string;
  onFilterChange: (next: string) => void;
  onCopied: (label: string, ok: boolean) => void;
  onToast: (message: string, tone: ToastTone) => void;
  onRefresh: () => Promise<void>;
  onConfirm: (req: ConfirmDialogRequest) => void;
  onOverlayOpenChange: (open: boolean) => void;
}) {
  const [permFilter, setPermFilter] = useState<"all" | "rw" | "ro">("all");
  const [addOpen, setAddOpen] = useState(false);
  const [addPubkey, setAddPubkey] = useState("");
  const [addPerm, setAddPerm] = useState<"rw" | "ro">("rw");
  const [addSubmitting, setAddSubmitting] = useState(false);
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});

  const setAddModalOpen = (next: boolean) => {
    if (next !== addOpen) {
      setAddOpen(next);
      onOverlayOpenChange(next);
    }
  };

  const handleAddSubmit = async (evt: FormEvent) => {
    evt.preventDefault();
    const pk = addPubkey.trim();
    if (!isValidPubkeyShape(pk)) {
      onToast("Enter a valid base64url Ed25519 public key.", "err");
      return;
    }
    setAddSubmitting(true);
    try {
      const receipt = await mutateHubMember(csrfToken, {
        op: "set",
        publicKey: pk,
        permissions: addPerm === "ro" ? ["read"] : ["read", "write"],
      });
      setAddPubkey("");
      setAddPerm("rw");
      setAddModalOpen(false);
      onToast(`Added member (seq #${receipt.seq}).`, "ok");
      await onRefresh();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "err");
    } finally {
      setAddSubmitting(false);
    }
  };

  const handlePermissionChange = async (
    member: HubOwnerUiMemberRow,
    nextVal: string,
  ) => {
    setBusyKeys((prev) => ({ ...prev, [member.publicKey]: true }));
    try {
      const receipt = await mutateHubMember(csrfToken, {
        op: "set",
        publicKey: member.publicKey,
        permissions: nextVal === "ro" ? ["read"] : ["read", "write"],
      });
      onToast(`Updated member permissions (seq #${receipt.seq}).`, "ok");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "err");
    } finally {
      setBusyKeys((prev) => {
        const next = { ...prev };
        delete next[member.publicKey];
        return next;
      });
      await onRefresh();
    }
  };

  const openRemoveDialog = (member: HubOwnerUiMemberRow) => {
    onConfirm({
      title: "Remove Swarm Member",
      description: "This change takes effect immediately on the Hub.",
      danger: true,
      confirmLabel: "Confirm Remove",
      paragraphs: [
        {
          text: "Removing this member immediately blocks all of their read and write requests on this Hub (403 MEMBER_EXCLUDED).",
          alert: true,
        },
        {
          text: "Other members stay unaffected and historical snapshot blocks remain intact.",
          muted: true,
        },
        ...(member.profile
          ? [{ text: `Profile: ${member.profile.name}` }]
          : []),
      ],
      codeText: member.publicKey,
      onConfirm: async () => {
        const receipt = await mutateHubMember(csrfToken, {
          op: "remove",
          publicKey: member.publicKey,
        });
        onToast(`Removed member (seq #${receipt.seq}).`, "ok");
        await onRefresh();
      },
    });
  };

  const q = filter.trim().toLowerCase();
  const filtered = snapshot.members.items.filter((m) => {
    const isRw = m.permissions.includes("write");
    if (permFilter === "rw" && !isRw) return false;
    if (permFilter === "ro" && isRw) return false;
    if (!q) return true;
    return (
      m.publicKey.toLowerCase().includes(q) ||
      (m.profile?.name.toLowerCase().includes(q) ?? false) ||
      (m.profile?.description?.toLowerCase().includes(q) ?? false)
    );
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200/80 pb-4 dark:border-slate-800">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
            Members
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Audit self-signed member profiles, update permissions, or remove
            access.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {snapshot.members.available ? (
            <Badge tone="muted">
              {snapshot.members.totalCount} total · {snapshot.members.rwCount}{" "}
              RW · {snapshot.members.roCount} RO
            </Badge>
          ) : null}
          {snapshot.session.writable ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setAddModalOpen(true);
              }}
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span>Add Member</span>
            </Button>
          ) : null}
        </div>
      </div>

      <Card>
        {!snapshot.members.available ? (
          <CardContent className="flex items-center gap-3 py-8 text-sm text-slate-500 dark:text-slate-400">
            <Users className="h-5 w-5 shrink-0 text-slate-400" />
            <span>{snapshot.members.reason ?? "Members unavailable."}</span>
          </CardContent>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2.5 border-b border-slate-100 p-4 dark:border-slate-800/80">
              <div className="relative min-w-[220px] flex-1 max-w-md">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <Input
                  id="view-search"
                  type="search"
                  className="pl-9"
                  placeholder="Filter by profile name, description, or public key…"
                  value={filter}
                  onChange={(e) => {
                    onFilterChange(e.target.value);
                  }}
                />
              </div>
              <SelectField
                ariaLabel="Filter members by permission"
                value={permFilter}
                options={PERM_FILTER_OPTIONS}
                onOpenChange={onOverlayOpenChange}
                onValueChange={(next) => {
                  setPermFilter(next === "rw" || next === "ro" ? next : "all");
                }}
                className="h-9 min-w-[152px]"
              />
            </div>

            {filtered.length === 0 ? (
              <CardContent className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                No members match the current filter.
              </CardContent>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200/80 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                      <th className="px-5 py-2.5">Member & Profile</th>
                      <th className="px-4 py-2.5">Public Key</th>
                      <th className="px-4 py-2.5">Permissions</th>
                      <th className="px-5 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {filtered.map((m) => {
                      const isRw = m.permissions.includes("write");
                      const isBusy = Boolean(busyKeys[m.publicKey]);
                      const displayLabel =
                        m.profile?.name ?? (m.isOwner ? "Owner" : m.publicKey);

                      return (
                        <tr
                          key={m.publicKey}
                          className={
                            m.isOwner
                              ? "bg-blue-50/30 dark:bg-blue-950/15"
                              : "transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                          }
                        >
                          <td className="px-5 py-3.5 align-top">
                            <div className="flex items-start gap-3">
                              <span
                                className={
                                  m.isOwner
                                    ? "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-amber-300/80 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                                    : "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-slate-100 text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                                }
                              >
                                {m.isOwner ? (
                                  <Crown className="h-4 w-4" />
                                ) : (
                                  getInitials(displayLabel)
                                )}
                              </span>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {m.profile ? (
                                    <span className="text-sm font-medium break-words text-slate-900 dark:text-slate-100">
                                      {m.profile.name}
                                    </span>
                                  ) : (
                                    <span className="text-xs italic text-slate-400 dark:text-slate-500">
                                      No self-signed profile
                                    </span>
                                  )}
                                  {m.isOwner ? (
                                    <Badge tone="info" size="xs">
                                      <Crown className="h-3 w-3" />
                                      <span>Owner</span>
                                    </Badge>
                                  ) : null}
                                </div>
                                {m.profile?.description ? (
                                  <div className="mt-0.5 text-xs break-words text-slate-500 dark:text-slate-400">
                                    {m.profile.description}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3.5 align-top">
                            <MonoValue
                              value={m.publicKey}
                              label="Member public key"
                              onCopied={onCopied}
                              head={10}
                              tail={6}
                              pill
                            />
                          </td>
                          <td className="px-4 py-3.5 align-top">
                            {m.immutable || !snapshot.session.writable ? (
                              <Badge
                                tone={isRw ? "success" : "muted"}
                                size="xs"
                              >
                                {isRw ? "Read + Write" : "Read only"}
                              </Badge>
                            ) : (
                              <SelectField
                                ariaLabel={`Permissions for ${m.profile?.name ?? m.publicKey}`}
                                value={isRw ? "rw" : "ro"}
                                disabled={isBusy}
                                options={MEMBER_PERM_OPTIONS}
                                onOpenChange={onOverlayOpenChange}
                                onValueChange={(nextVal) => {
                                  void handlePermissionChange(m, nextVal);
                                }}
                              />
                            )}
                          </td>
                          <td className="px-5 py-3.5 align-top">
                            <div className="flex items-center justify-end gap-1.5">
                              {m.immutable ? (
                                <Badge tone="muted" size="xs">
                                  <Lock className="h-3 w-3" />
                                  <span>Immutable</span>
                                </Badge>
                              ) : !snapshot.session.writable ? (
                                <Badge tone="muted" size="xs">
                                  Read-only
                                </Badge>
                              ) : isBusy ? (
                                <Badge tone="info" size="xs">
                                  Saving…
                                </Badge>
                              ) : (
                                <Button
                                  variant="destructive-outline"
                                  size="sm"
                                  onClick={() => {
                                    openRemoveDialog(m);
                                  }}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  <span>Remove</span>
                                </Button>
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

      {/* Add Member Radix Dialog */}
      <DialogModal
        open={addOpen}
        onOpenChange={(next) => {
          if (!addSubmitting) setAddModalOpen(next);
        }}
        title={
          <span className="inline-flex items-center gap-2">
            <UserPlus className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            <span>Add Swarm Member</span>
          </span>
        }
        description="Pre-authorize an Ed25519 public key directly in Hub membership."
      >
        <form
          onSubmit={(e) => {
            void handleAddSubmit(e);
          }}
          className="space-y-4"
        >
          <div className="space-y-1.5">
            <label
              htmlFor="add-member-pubkey"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Ed25519 Public Key (base64url)
            </label>
            <Input
              id="add-member-pubkey"
              type="text"
              autoComplete="off"
              className="font-mono text-xs"
              placeholder="e.g. 3c8e..."
              value={addPubkey}
              onChange={(e) => {
                setAddPubkey(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Permissions
            </span>
            <SelectField
              ariaLabel="New member permissions"
              value={addPerm}
              options={MEMBER_PERM_OPTIONS}
              onValueChange={(next) => {
                setAddPerm(next === "ro" ? "ro" : "rw");
              }}
              className="h-9 w-full"
            />
          </div>
          <p className="m-0 rounded-lg border border-slate-200/80 bg-slate-50 px-3 py-2 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
            If this public key has a pending join request, adding it will
            automatically clear the pending request.
          </p>
          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              variant="outline"
              disabled={addSubmitting}
              onClick={() => {
                setAddModalOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={addSubmitting}>
              {addSubmitting ? "Adding…" : "Add Member"}
            </Button>
          </div>
        </form>
      </DialogModal>
    </div>
  );
}
