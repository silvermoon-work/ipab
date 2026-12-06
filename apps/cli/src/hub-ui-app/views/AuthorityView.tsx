import { useState, type FormEvent } from "react";
import {
  Info,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type { HubOwnerUiSnapshot } from "../../hub-ui-html.js";
import {
  HubApiError,
  fmtTime,
  isValidPubkeyShape,
  shortKey,
  updateHubAuthority,
} from "../api.js";
import type { ConfirmDialogRequest } from "../components/ConfirmDialog.js";
import type { ToastTone } from "../components/ToastStack.js";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DialogModal,
  Input,
  MonoValue,
  SelectField,
  Tooltip,
} from "../components/ui/primitives.js";

const AUTHORITY_CONFLICT_MESSAGE =
  "Authority list changed concurrently (revision mismatch). Refreshing…";

export function AuthorityView({
  snapshot,
  csrfToken,
  onCopied,
  onToast,
  onRefresh,
  onConfirm,
  onOverlayOpenChange,
}: {
  snapshot: HubOwnerUiSnapshot;
  csrfToken: string;
  onCopied: (label: string, ok: boolean) => void;
  onToast: (message: string, tone: ToastTone) => void;
  onRefresh: () => Promise<void>;
  onConfirm: (req: ConfirmDialogRequest) => void;
  onOverlayOpenChange: (open: boolean) => void;
}) {
  const [newKeyInput, setNewKeyInput] = useState("");
  const [addingKey, setAddingKey] = useState(false);

  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceTarget, setReplaceTarget] = useState("");
  const [replaceNewKey, setReplaceNewKey] = useState("");
  const [replacing, setReplacing] = useState(false);

  const auth = snapshot.authority;
  const authorityVerified =
    snapshot.trust.authoritySignatureValid &&
    snapshot.trust.errorCode !== "INVALID_AUTHORITY_EPOCH";
  const activeHubStatusText = !authorityVerified
    ? "Authority unverified"
    : snapshot.trust.hubKeyAuthorized
      ? "Active hub verified"
      : "Active hub not authorized";

  const setReplaceModalOpen = (next: boolean) => {
    if (next !== replaceOpen) {
      setReplaceOpen(next);
      onOverlayOpenChange(next);
    }
  };

  const openReplaceFor = (targetKey: string) => {
    setReplaceTarget(targetKey);
    setReplaceNewKey("");
    setReplaceModalOpen(true);
  };

  const handleAuthorizeSubmit = async (evt: FormEvent) => {
    evt.preventDefault();
    if (!auth) return;
    const key = newKeyInput.trim();
    if (!isValidPubkeyShape(key)) {
      onToast("Enter a valid base64url Ed25519 public key.", "err");
      return;
    }
    if (auth.authorizedHubKeys.includes(key)) {
      onToast("That Hub key is already authorized.", "err");
      return;
    }
    setAddingKey(true);
    try {
      await updateHubAuthority(csrfToken, {
        authorizedHubKeys: [...auth.authorizedHubKeys, key],
        expectedAuthorityEpoch: auth.authorityEpoch + 1,
      });
      setNewKeyInput("");
      onToast("Authorized new Hub key.", "ok");
      await onRefresh();
    } catch (cause) {
      if (
        cause instanceof HubApiError &&
        cause.code === "INVALID_AUTHORITY_EPOCH"
      ) {
        onToast(AUTHORITY_CONFLICT_MESSAGE, "err");
        await onRefresh();
      } else {
        onToast(cause instanceof Error ? cause.message : String(cause), "err");
      }
    } finally {
      setAddingKey(false);
    }
  };

  const handleReplaceSubmit = async (evt: FormEvent) => {
    evt.preventDefault();
    if (!auth) return;
    const effectiveTarget = auth.authorizedHubKeys.includes(replaceTarget)
      ? replaceTarget
      : (auth.authorizedHubKeys[0] ?? "");
    const replacement = replaceNewKey.trim();
    if (!isValidPubkeyShape(replacement)) {
      onToast("Enter a valid replacement Ed25519 public key.", "err");
      return;
    }
    const nextKeys = [
      ...new Set(
        auth.authorizedHubKeys.map((k) =>
          k === effectiveTarget ? replacement : k,
        ),
      ),
    ];
    setReplacing(true);
    try {
      await updateHubAuthority(csrfToken, {
        authorizedHubKeys: nextKeys,
        expectedAuthorityEpoch: auth.authorityEpoch + 1,
      });
      setReplaceNewKey("");
      setReplaceModalOpen(false);
      onToast("Replaced Hub key atomically.", "ok");
      await onRefresh();
    } catch (cause) {
      if (
        cause instanceof HubApiError &&
        cause.code === "INVALID_AUTHORITY_EPOCH"
      ) {
        onToast(AUTHORITY_CONFLICT_MESSAGE, "err");
        setReplaceModalOpen(false);
        await onRefresh();
      } else {
        onToast(cause instanceof Error ? cause.message : String(cause), "err");
      }
    } finally {
      setReplacing(false);
    }
  };

  const openRevokeDialog = (publicKey: string, isActive: boolean) => {
    if (!auth) return;
    const nextKeys = auth.authorizedHubKeys.filter((k) => k !== publicKey);
    onConfirm({
      title: isActive ? "Revoke ACTIVE Hub Key" : "Revoke Authorized Hub Key",
      description: `Authorized keys: ${auth.authorizedHubKeys.length} → ${nextKeys.length}`,
      danger: true,
      confirmLabel: "Confirm Revoke",
      paragraphs: [
        ...(isActive
          ? [
              {
                text: "WARNING: This key belongs to the currently active Hub! Revoking it immediately invalidates this Hub's headSignature attestation for all clients until traffic switches to another authorized Hub.",
                alert: true,
              },
            ]
          : [
              {
                text: "This removes the standby Hub key from future attestation authority.",
                muted: true,
              },
            ]),
      ],
      codeText: publicKey,
      ...(isActive ? { requireTypedMatch: publicKey.slice(-8) } : {}),
      onConfirm: async () => {
        try {
          await updateHubAuthority(csrfToken, {
            authorizedHubKeys: nextKeys,
            expectedAuthorityEpoch: auth.authorityEpoch + 1,
          });
          onToast("Revoked Hub key.", "ok");
          await onRefresh();
        } catch (cause) {
          if (
            cause instanceof HubApiError &&
            cause.code === "INVALID_AUTHORITY_EPOCH"
          ) {
            onToast(AUTHORITY_CONFLICT_MESSAGE, "err");
            await onRefresh();
            return;
          }
          throw cause;
        }
      },
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200/80 pb-4 dark:border-slate-800">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
            Hub Authority
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Owner-signed set of Hub host keys authorized to attest HEAD
            pointers.
          </p>
        </div>
        {auth ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              tone={
                authorityVerified && snapshot.trust.hubKeyAuthorized
                  ? "success"
                  : "danger"
              }
            >
              {authorityVerified && snapshot.trust.hubKeyAuthorized ? (
                <ShieldCheck className="h-3.5 w-3.5" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5" />
              )}
              <span>{activeHubStatusText}</span>
            </Badge>
            <Badge tone="muted">
              {auth.authorizedHubKeys.length} Authorized
            </Badge>
          </div>
        ) : null}
      </div>

      {/* Authority Info Banner */}
      <div className="flex items-start gap-3 rounded-xl border border-blue-200/80 bg-blue-50/70 px-4 py-3 text-xs leading-relaxed text-blue-900 dark:border-blue-900/70 dark:bg-blue-950/40 dark:text-blue-200">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
        <span>
          <strong className="font-semibold">Hub Authority</strong> is an
          Owner-signed allowlist of Hub host keys permitted to attest swarm HEAD
          updates. Daily file and member changes do not modify this allowlist.
        </span>
      </div>

      {!auth ? (
        <Card>
          <CardContent className="flex items-center gap-3 py-8 text-sm text-slate-500 dark:text-slate-400">
            <KeyRound className="h-5 w-5 shrink-0 text-slate-400" />
            <span>Hub Authority data is currently unavailable.</span>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Authorized Hub Keys Card */}
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <CardTitle>Authorized Hub Keys</CardTitle>
                <Badge tone="muted" size="xs">
                  {auth.keys.length} key(s)
                </Badge>
              </div>
              {snapshot.session.writable ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    openReplaceFor(auth.authorizedHubKeys[0] ?? "");
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Atomic Replace Key</span>
                </Button>
              ) : null}
            </CardHeader>

            <div className="grid grid-cols-1 gap-4 border-b border-slate-100 px-5 py-4 sm:grid-cols-3 dark:border-slate-800/80">
              <div className="space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Authorized Keys
                </div>
                <div className="text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                  {auth.authorizedHubKeys.length} Authorized
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {activeHubStatusText}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Updated
                </div>
                <div className="text-xs tabular-nums text-slate-700 dark:text-slate-300">
                  {fmtTime(auth.updatedAt)}
                </div>
                <div className="text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
                  Revision #{auth.authorityEpoch}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Authority CID
                </div>
                <MonoValue
                  value={auth.authorityCid}
                  label="authorityCid"
                  onCopied={onCopied}
                  head={10}
                  tail={6}
                  pill
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200/80 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                    <th className="px-5 py-2.5">Hub Public Key</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-5 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {auth.keys.map((entry) => {
                    const lastKeyGuard = auth.keys.length <= 1;
                    return (
                      <tr
                        key={entry.publicKey}
                        className={
                          entry.active
                            ? "bg-emerald-50/35 dark:bg-emerald-950/15"
                            : "transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                        }
                      >
                        <td className="px-5 py-3.5">
                          <MonoValue
                            value={entry.publicKey}
                            label="Hub public key"
                            onCopied={onCopied}
                            head={14}
                            tail={8}
                            pill
                          />
                        </td>
                        <td className="px-4 py-3.5">
                          {entry.active ? (
                            <Badge tone="success" size="xs">
                              <ShieldCheck className="h-3 w-3" />
                              <span>Active Hub</span>
                            </Badge>
                          ) : (
                            <Badge tone="muted" size="xs">
                              Authorized Standby
                            </Badge>
                          )}
                        </td>
                        <td className="px-5 py-3.5">
                          <div className="flex items-center justify-end gap-1.5">
                            {!snapshot.session.writable ? (
                              <Badge tone="muted" size="xs">
                                Read-only
                              </Badge>
                            ) : (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    openReplaceFor(entry.publicKey);
                                  }}
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                  <span>Replace</span>
                                </Button>
                                {lastKeyGuard ? (
                                  <Tooltip content="Cannot revoke the last authorized Hub key (prevents 0-key lockout). Use Replace to rotate atomically.">
                                    <span className="inline-flex">
                                      <Button
                                        variant="destructive-outline"
                                        size="sm"
                                        disabled
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                        <span>Revoke</span>
                                      </Button>
                                    </span>
                                  </Tooltip>
                                ) : (
                                  <Button
                                    variant="destructive-outline"
                                    size="sm"
                                    onClick={() => {
                                      openRevokeDialog(
                                        entry.publicKey,
                                        entry.active,
                                      );
                                    }}
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                    <span>Revoke</span>
                                  </Button>
                                )}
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

            {auth.keys.length <= 1 && snapshot.session.writable ? (
              <div className="border-t border-slate-100 px-5 py-3 text-xs text-slate-500 dark:border-slate-800/80 dark:text-slate-400">
                Self-lockout guard active: the last remaining authorized Hub key
                cannot be revoked directly. Use{" "}
                <strong className="font-medium text-slate-700 dark:text-slate-300">
                  Replace
                </strong>{" "}
                to swap keys in one atomic update.
              </div>
            ) : null}
          </Card>

          {/* Authorize New Hub Key Form */}
          {snapshot.session.writable ? (
            <Card>
              <CardHeader>
                <CardTitle>Authorize New Hub Key</CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  onSubmit={(e) => {
                    void handleAuthorizeSubmit(e);
                  }}
                  className="space-y-3"
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row">
                    <Input
                      type="text"
                      autoComplete="off"
                      className="flex-1 font-mono text-xs"
                      placeholder="New Hub Ed25519 public key (base64url)"
                      value={newKeyInput}
                      onChange={(e) => {
                        setNewKeyInput(e.target.value);
                      }}
                    />
                    <Button
                      variant="primary"
                      size="md"
                      type="submit"
                      disabled={addingKey}
                    >
                      <Plus className="h-4 w-4" />
                      <span>
                        {addingKey ? "Authorizing…" : "Authorize Key"}
                      </span>
                    </Button>
                  </div>
                  <p className="m-0 text-xs text-slate-500 dark:text-slate-400">
                    Adds 1 standby Hub host key signed by your local Owner
                    identity (authorized keys: {auth.authorizedHubKeys.length} →{" "}
                    {auth.authorizedHubKeys.length + 1}).
                  </p>
                </form>
              </CardContent>
            </Card>
          ) : null}

          {/* Atomic Replace Key Radix Dialog */}
          <DialogModal
            open={replaceOpen}
            onOpenChange={(next) => {
              if (!replacing) setReplaceModalOpen(next);
            }}
            title={
              <span className="inline-flex items-center gap-2">
                <RefreshCw className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                <span>Atomic Replace Hub Key</span>
              </span>
            }
            description="Atomically adds the replacement key and removes the old key in a single update (prevents 0-key lockout)."
          >
            <form
              onSubmit={(e) => {
                void handleReplaceSubmit(e);
              }}
              className="space-y-4"
            >
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Key to Replace
                </span>
                <SelectField
                  ariaLabel="Hub key to replace"
                  value={
                    auth.authorizedHubKeys.includes(replaceTarget)
                      ? replaceTarget
                      : (auth.authorizedHubKeys[0] ?? "")
                  }
                  options={auth.authorizedHubKeys.map((k) => ({
                    value: k,
                    label:
                      shortKey(k, 14, 8) +
                      (k === snapshot.info?.hubPublicKey
                        ? " (Active Hub)"
                        : ""),
                    mono: true,
                  }))}
                  onValueChange={setReplaceTarget}
                  className="h-9 w-full font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="replace-hub-key-input"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Replacement Hub Ed25519 Public Key
                </label>
                <Input
                  id="replace-hub-key-input"
                  type="text"
                  autoComplete="off"
                  className="font-mono text-xs"
                  placeholder="Replacement Hub Ed25519 public key (base64url)"
                  value={replaceNewKey}
                  onChange={(e) => {
                    setReplaceNewKey(e.target.value);
                  }}
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  variant="outline"
                  disabled={replacing}
                  onClick={() => {
                    setReplaceModalOpen(false);
                  }}
                >
                  Cancel
                </Button>
                <Button variant="primary" type="submit" disabled={replacing}>
                  {replacing ? "Replacing…" : "Replace Key"}
                </Button>
              </div>
            </form>
          </DialogModal>
        </>
      )}
    </div>
  );
}
