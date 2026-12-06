import { useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  HardDrive,
  Hash,
  History,
  Inbox,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Users,
} from "lucide-react";
import type { HubOwnerUiSnapshot, HubUiChangeKind } from "../../hub-ui-html.js";
import { cn, fmtBytes, fmtTime, type ViewId } from "../api.js";
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CopyButton,
  Input,
  MonoValue,
} from "../components/ui/primitives.js";

const CHANGE_BADGE_MAP: Record<
  HubUiChangeKind,
  { label: string; className: string }
> = {
  fs: {
    label: "FS",
    className:
      "bg-blue-50 text-blue-700 border-blue-200/80 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/70",
  },
  membership: {
    label: "Membership",
    className:
      "bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70",
  },
  profiles: {
    label: "Profile",
    className:
      "bg-violet-50 text-violet-700 border-violet-200/80 dark:bg-violet-950/60 dark:text-violet-300 dark:border-violet-800/70",
  },
  authority: {
    label: "Authority",
    className:
      "bg-amber-50 text-amber-700 border-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70",
  },
};

function KpiCard({
  label,
  value,
  sub,
  icon,
  tone = "default",
  onClick,
}: {
  label: string;
  value: string;
  sub: string;
  icon: ReactNode;
  tone?: "default" | "warning" | "danger" | "info";
  onClick?: () => void;
}) {
  const inner = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
          {label}
        </span>
        <span
          className={cn(
            "inline-flex h-7 w-7 items-center justify-center rounded-lg border",
            tone === "danger" &&
              "border-rose-200/80 bg-rose-50 text-rose-600 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-400",
            tone === "warning" &&
              "border-amber-200/80 bg-amber-50 text-amber-600 dark:border-amber-900/70 dark:bg-amber-950/50 dark:text-amber-400",
            tone === "info" &&
              "border-blue-200/80 bg-blue-50 text-blue-600 dark:border-blue-900/70 dark:bg-blue-950/50 dark:text-blue-400",
            tone === "default" &&
              "border-slate-200/80 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-slate-800/70 dark:text-slate-300",
          )}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2.5 flex items-baseline justify-between gap-2">
        <div className="truncate text-lg font-semibold tracking-tight tabular-nums text-slate-900 dark:text-slate-50">
          {value}
        </div>
        {onClick ? (
          <ArrowUpRight className="h-4 w-4 shrink-0 text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-blue-600 dark:group-hover:text-blue-400" />
        ) : null}
      </div>
      <div className="mt-1 truncate text-xs text-slate-500 tabular-nums dark:text-slate-400">
        {sub}
      </div>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="group flex w-full flex-col rounded-xl border border-slate-200/90 bg-white p-4 text-left shadow-2xs transition-all hover:-translate-y-0.5 hover:border-blue-300 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 cursor-pointer dark:border-slate-800 dark:bg-slate-900/80 dark:hover:border-blue-700/80"
      >
        {inner}
      </button>
    );
  }
  return (
    <div className="flex flex-col rounded-xl border border-slate-200/90 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900/80">
      {inner}
    </div>
  );
}

export function OverviewView({
  snapshot,
  onNavigate,
  onCopied,
}: {
  snapshot: HubOwnerUiSnapshot;
  onNavigate: (view: ViewId) => void;
  onCopied: (label: string, ok: boolean) => void;
}) {
  const [inviteJoinCode, setInviteJoinCode] = useState("");
  const [inviteAlias, setInviteAlias] = useState("");

  const queuePct = snapshot.requests.maxPendingRequests
    ? Math.min(
        100,
        Math.round(
          (snapshot.requests.pendingCount /
            snapshot.requests.maxPendingRequests) *
            100,
        ),
      )
    : 0;

  const buildCommands = () => {
    const baseJoin = [
      "ipab swarm join",
      snapshot.target.hubUrl,
      "--owner",
      snapshot.target.expectedOwner,
    ];
    const baseConnect = [
      "ipab swarm connect",
      snapshot.target.hubUrl,
      "--owner",
      snapshot.target.expectedOwner,
    ];
    const codeVal = inviteJoinCode.trim();
    const aliasVal = inviteAlias.trim();
    if (codeVal) baseJoin.push("--code", JSON.stringify(codeVal));
    if (aliasVal) {
      baseJoin.push("--alias", aliasVal);
      baseConnect.push("--alias", aliasVal);
    }
    return {
      join: baseJoin.join(" "),
      connect: baseConnect.join(" "),
    };
  };

  const commands = buildCommands();
  const authorityVerified =
    snapshot.trust.authoritySignatureValid &&
    snapshot.trust.errorCode !== "INVALID_AUTHORITY_EPOCH";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200/80 pb-4 dark:border-slate-800">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
            Overview
          </h2>
          <p className="mt-1 text-xs text-slate-500 break-words dark:text-slate-400">
            {snapshot.info ? (
              <>
                Swarm{" "}
                <code className="font-mono text-slate-700 dark:text-slate-300">
                  {snapshot.info.swarmId}
                </code>{" "}
                · {snapshot.info.name}
              </>
            ) : (
              snapshot.target.hubUrl
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={snapshot.trust.verified ? "success" : "danger"}>
            {snapshot.trust.verified ? (
              <ShieldCheck className="h-3.5 w-3.5" />
            ) : (
              <ShieldAlert className="h-3.5 w-3.5" />
            )}
            <span>
              {snapshot.trust.verified ? "2-hop Verified" : "Unverified"}
            </span>
          </Badge>
          <Badge tone={snapshot.session.writable ? "success" : "warning"}>
            {snapshot.session.writable ? "Owner Writable" : "Read-only"}
          </Badge>
        </div>
      </div>

      {/* 6 Balanced KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <KpiCard
          label="Sequence (seq)"
          value={snapshot.info ? `#${snapshot.info.seq}` : "—"}
          sub={
            snapshot.pointers
              ? fmtTime(snapshot.pointers.updatedAt)
              : "Unavailable"
          }
          icon={<Hash className="h-3.5 w-3.5" />}
        />
        <KpiCard
          label="Pending Requests"
          value={
            snapshot.requests.available
              ? `${snapshot.requests.pendingCount} / ${snapshot.requests.maxPendingRequests}`
              : "Owner only"
          }
          sub={
            snapshot.requests.available
              ? "Review pending join queue"
              : (snapshot.requests.reason ?? "Unavailable")
          }
          icon={<Inbox className="h-3.5 w-3.5" />}
          tone={
            !snapshot.requests.available
              ? "default"
              : queuePct >= 90
                ? "danger"
                : queuePct >= 75
                  ? "warning"
                  : snapshot.requests.pendingCount > 0
                    ? "info"
                    : "default"
          }
          onClick={() => {
            onNavigate("requests");
          }}
        />
        <KpiCard
          label="Members"
          value={
            snapshot.members.available
              ? String(snapshot.members.totalCount)
              : "—"
          }
          sub={
            snapshot.members.available
              ? `${snapshot.members.rwCount} RW · ${snapshot.members.roCount} RO`
              : (snapshot.members.reason ?? "Unavailable")
          }
          icon={<Users className="h-3.5 w-3.5" />}
          onClick={() => {
            onNavigate("members");
          }}
        />
        <KpiCard
          label="History Window"
          value={
            snapshot.historyWindow.configuredMax !== null
              ? `${snapshot.historyWindow.observedCount} / ${snapshot.historyWindow.configuredMax}`
              : `${snapshot.historyWindow.observedCount} / ${snapshot.historyWindow.defaultMax}`
          }
          sub={
            snapshot.historyWindow.source === "same-host-local"
              ? "Exact persisted maxHistory"
              : "Observed / default baseline"
          }
          icon={<History className="h-3.5 w-3.5" />}
        />
        <KpiCard
          label="Hub Authority"
          value={
            snapshot.authority
              ? `${snapshot.authority.authorizedHubKeys.length} Authorized`
              : "—"
          }
          sub={
            !snapshot.authority
              ? "Unavailable"
              : !authorityVerified
                ? "Authority unverified"
                : snapshot.trust.hubKeyAuthorized
                  ? "Active hub verified"
                  : "Active hub not authorized"
          }
          icon={<KeyRound className="h-3.5 w-3.5" />}
          tone={
            authorityVerified && snapshot.trust.hubKeyAuthorized
              ? "default"
              : "danger"
          }
          onClick={() => {
            onNavigate("authority");
          }}
        />
        <KpiCard
          label="Storage & GC"
          value={
            snapshot.storage.available
              ? `${snapshot.storage.blockCount ?? 0} blocks · ${fmtBytes(snapshot.storage.totalBytes)}`
              : "Local-only"
          }
          sub={
            snapshot.storage.available
              ? "Read-only scan of --hub-dir"
              : "Unavailable over remote Hub v1"
          }
          icon={<HardDrive className="h-3.5 w-3.5" />}
        />
      </div>

      {/* Swarm Identity & Live Attestation */}
      <Card>
        <CardHeader>
          <CardTitle>Swarm Identity & Live Attestation</CardTitle>
          {snapshot.info ? (
            <Badge
              tone={snapshot.trust.verified ? "success" : "danger"}
              size="xs"
            >
              {snapshot.trust.verified
                ? `Signed ${fmtTime(snapshot.info.signedAt)}`
                : (snapshot.trust.errorCode ?? "Unverified")}
            </Badge>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <div className="min-w-0 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Swarm ID
              </div>
              <div className="font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
                {snapshot.info?.swarmId ?? "—"}
              </div>
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Swarm Name
              </div>
              <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                {snapshot.info?.name ?? "—"}
              </div>
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Owner Anchor
              </div>
              <MonoValue
                value={snapshot.target.expectedOwner}
                label="Owner public key"
                onCopied={onCopied}
                head={8}
                tail={6}
                pill
              />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Active Hub Key
              </div>
              {snapshot.info ? (
                <MonoValue
                  value={snapshot.info.hubPublicKey}
                  label="Hub public key"
                  onCopied={onCopied}
                  head={8}
                  tail={6}
                  pill
                />
              ) : (
                <div className="text-xs text-slate-400">—</div>
              )}
            </div>
          </div>

          {snapshot.pointers ? (
            <div className="border-t border-slate-100 pt-4 dark:border-slate-800/80">
              <div className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Current Verified DAG Pointers
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {(
                  [
                    ["headCid", snapshot.pointers.headCid],
                    ["snapshotCid", snapshot.pointers.snapshotCid],
                    ["fsRootCid", snapshot.pointers.fsRootCid],
                    ["membershipCid", snapshot.pointers.membershipCid],
                    ["profilesCid", snapshot.pointers.profilesCid],
                    ["authorityCid", snapshot.pointers.authorityCid],
                  ] as const
                ).map(([label, cid]) => (
                  <div
                    key={label}
                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/75 bg-slate-50/70 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/50"
                  >
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      {label}
                    </span>
                    <MonoValue
                      value={cid}
                      label={label}
                      onCopied={onCopied}
                      head={8}
                      tail={6}
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Terminal-styled Invite Commands */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Terminal className="h-3.5 w-3.5 text-slate-400" />
            <CardTitle>Invite Commands</CardTitle>
          </div>
          <Badge tone="muted" size="xs">
            Ephemeral · Memory-only
          </Badge>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label
                htmlFor="invite-code"
                className="block text-xs font-medium text-slate-600 dark:text-slate-400"
              >
                Optional <code className="font-mono">--code</code> (never
                persisted)
              </label>
              <Input
                id="invite-code"
                type="text"
                autoComplete="off"
                placeholder="e.g. team-invite-2026"
                value={inviteJoinCode}
                onChange={(e) => {
                  setInviteJoinCode(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <label
                htmlFor="invite-alias"
                className="block text-xs font-medium text-slate-600 dark:text-slate-400"
              >
                Optional <code className="font-mono">--alias</code>
              </label>
              <Input
                id="invite-alias"
                type="text"
                autoComplete="off"
                placeholder="e.g. work"
                value={inviteAlias}
                onChange={(e) => {
                  setInviteAlias(e.target.value);
                }}
              />
            </div>
          </div>

          <div className="space-y-3">
            {(
              [
                {
                  title: "Request to Join (non-member)",
                  cmd: commands.join,
                  copyLabel: "swarm join command",
                },
                {
                  title: "Connect Directly (pre-authorized member)",
                  cmd: commands.connect,
                  copyLabel: "swarm connect command",
                },
              ] as const
            ).map((item) => (
              <div key={item.title} className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  {item.title}
                </div>
                <div className="flex items-start justify-between gap-3 rounded-lg border border-slate-800/80 bg-slate-950 px-3.5 py-2.5 text-xs text-slate-100 dark:border-slate-800 dark:bg-black/70">
                  <pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-all font-mono leading-relaxed">
                    <span className="select-none text-slate-500">$ </span>
                    {item.cmd}
                  </pre>
                  <CopyButton
                    text={item.cmd}
                    label={item.copyLabel}
                    onCopied={onCopied}
                    className="border-slate-700 bg-slate-900 text-slate-200 hover:border-slate-600 hover:bg-slate-800 hover:text-white"
                  />
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Bounded History Window */}
      <Card>
        <CardHeader>
          <CardTitle>Bounded History Window</CardTitle>
          <Badge tone="muted" size="xs">
            {snapshot.history.length} snapshot(s)
          </Badge>
        </CardHeader>
        <CardContent className="p-0">
          {snapshot.history.length === 0 ? (
            <div className="px-5 py-6 text-sm text-slate-500 dark:text-slate-400">
              No snapshots loaded.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200/80 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                    <th className="px-5 py-2.5">Seq</th>
                    <th className="px-4 py-2.5">Snapshot CID</th>
                    <th className="px-4 py-2.5">Updated</th>
                    <th className="px-4 py-2.5">FS Root</th>
                    <th className="px-5 py-2.5">Changes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {snapshot.history.map((item) => (
                    <tr
                      key={item.snapshotCid}
                      className="transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/35"
                    >
                      <td className="px-5 py-3 font-medium tabular-nums text-slate-900 dark:text-slate-100">
                        <span className="inline-flex items-center gap-1.5">
                          <span>#{item.seq}</span>
                          {item.current ? (
                            <Badge tone="info" size="xs">
                              HEAD
                            </Badge>
                          ) : null}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <MonoValue
                          value={item.snapshotCid}
                          label="snapshotCid"
                          onCopied={onCopied}
                          head={10}
                          tail={6}
                        />
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap tabular-nums text-slate-600 dark:text-slate-300">
                        {fmtTime(item.updatedAt)}
                      </td>
                      <td className="px-4 py-3">
                        <MonoValue
                          value={item.fsRootCid}
                          label="fsRootCid"
                          onCopied={onCopied}
                          head={10}
                          tail={6}
                        />
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {item.changes.length === 0 ? (
                            <Badge tone="muted" size="xs">
                              Baseline
                            </Badge>
                          ) : (
                            item.changes.map((ch) => {
                              const style = CHANGE_BADGE_MAP[ch];
                              return (
                                <span
                                  key={ch}
                                  className={cn(
                                    "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4",
                                    style.className,
                                  )}
                                >
                                  {style.label}
                                </span>
                              );
                            })
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Protocol Limits & Queue Pressure */}
      <Card>
        <CardHeader>
          <CardTitle>Protocol Limits & Queue Pressure</CardTitle>
          <Badge tone="muted" size="xs">
            Default baseline policy
          </Badge>
        </CardHeader>
        <CardContent className="space-y-5">
          {snapshot.info?.limits ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {(
                [
                  [
                    "maxBlockBytes",
                    fmtBytes(snapshot.info.limits.maxBlockBytes),
                  ],
                  ["maxBatchCids", String(snapshot.info.limits.maxBatchCids)],
                  [
                    "maxBatchBytes",
                    fmtBytes(snapshot.info.limits.maxBatchBytes),
                  ],
                  [
                    "maxMutationOps",
                    String(snapshot.info.limits.maxMutationOps),
                  ],
                ] as const
              ).map(([k, v]) => (
                <div
                  key={k}
                  className="rounded-lg border border-slate-200/75 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-950/50"
                >
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {k}
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {v}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                Join Request Queue Pressure
              </span>
              <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {snapshot.requests.pendingCount} /{" "}
                {snapshot.requests.maxPendingRequests} ({queuePct}%)
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
              <div
                className={cn(
                  "h-full rounded-full transition-all duration-300",
                  queuePct >= 90
                    ? "bg-rose-500"
                    : queuePct >= 75
                      ? "bg-amber-500"
                      : "bg-blue-600 dark:bg-blue-500",
                )}
                style={{ width: `${queuePct}%` }}
              />
            </div>
          </div>

          <div className="space-y-1.5 border-t border-slate-100 pt-3.5 text-xs leading-relaxed text-slate-500 dark:border-slate-800/80 dark:text-slate-400">
            <p className="m-0">{snapshot.policy.note}</p>
            <p className="m-0">{snapshot.storage.note}</p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
