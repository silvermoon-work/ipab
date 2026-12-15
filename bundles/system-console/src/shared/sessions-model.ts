import {
  shortCid,
  type CloseOperationResponse,
  type ConsoleCloseAction,
  type OutputGuardAssessment,
  type RunEntry,
  type RunScope,
  type RunsSampleCounts,
  type SessionNoteEvent,
  type ShutdownNegotiationDetail,
  type ShutdownNegotiationOutcome,
} from "./model.js";

export type StatusTone = "success" | "info" | "warning" | "danger" | "neutral";

export type RuntimeStatusKind =
  | "closing"
  | "disconnected"
  | "failed"
  | "interrupted"
  | "detached"
  | "running"
  | "completed"
  | "ended-no-history"
  | "unknown";

export interface RuntimeStatusInfo {
  readonly kind: RuntimeStatusKind;
  readonly label: string;
  readonly sublabel: string;
  readonly tone: StatusTone;
}

export type SaveOutputStatusKind =
  | "dirty"
  | "confirmed-with-draft"
  | "draft-only"
  | "confirmed-local"
  | "no-confirmed-output"
  | "never-saved"
  | "unknown";

export interface SaveOutputStatusInfo {
  readonly kind: SaveOutputStatusKind;
  readonly label: string;
  readonly sublabel: string;
  readonly tone: StatusTone;
}

export function toneBadgeClass(tone: StatusTone): string {
  if (tone === "success") return "badge badge-ok";
  if (tone === "danger") return "badge badge-danger";
  if (tone === "warning") return "badge badge-warn";
  if (tone === "info") return "badge badge-info";
  return "badge badge-muted";
}

export function deriveRuntimeStatus(entry: RunEntry): RuntimeStatusInfo {
  const status = entry.sessionStatus;
  const phase = entry.phase;

  if (status === "closing" || phase === "finalizing") {
    return {
      kind: "closing",
      label: "关闭中",
      sublabel: "正在执行关闭或收尾",
      tone: "info",
    };
  }
  if (status === "disconnected") {
    return {
      kind: "disconnected",
      label: "连接中断",
      sublabel: "控制通道断开，不直接代表进程已退出",
      tone: "warning",
    };
  }
  if (status === "crashed" || phase === "failed") {
    const reason = entry.sessionReason?.code
      ? `原因：${entry.sessionReason.code}`
      : entry.error
        ? entry.error
        : "运行异常终止";
    return {
      kind: "failed",
      label: "失败 / 崩溃",
      sublabel: reason,
      tone: "danger",
    };
  }
  if (status === "interrupted" || phase === "cancelled") {
    return {
      kind: "interrupted",
      label: "被中断",
      sublabel: "用户取消、外部中断或守护进程重启导致中断",
      tone: "warning",
    };
  }
  if (status === "detached") {
    return {
      kind: "detached",
      label: "无人附着",
      sublabel: "仍在运行，当前无视口附着（不等于已结束）",
      tone: "info",
    };
  }
  if (
    status === "active" ||
    status === "starting" ||
    phase === "running" ||
    phase === "prepared"
  ) {
    return {
      kind: "running",
      label: "运行中",
      sublabel: "进程 / 会话活跃",
      tone: "success",
    };
  }
  if (phase === "succeeded" || status === "finished") {
    return {
      kind: "completed",
      label: "正常结束",
      sublabel:
        entry.historyEnabled === false
          ? "已正常结束（未启用历史记录）"
          : "已正常结束",
      tone: "neutral",
    };
  }
  if (phase === "session-only" && entry.processAlive === false) {
    return {
      kind: "ended-no-history",
      label: "已结束（无历史）",
      sublabel: "进程已退出但未匹配到历史记录",
      tone: "neutral",
    };
  }
  return {
    kind: "unknown",
    label: "状态未知",
    sublabel: "宿主观测信息不足",
    tone: "neutral",
  };
}

export function deriveSaveOutputStatus(entry: RunEntry): SaveOutputStatusInfo {
  const hasDraft = Boolean(entry.hasPendingDraft || entry.pendingDraft);
  const confirmedCid = entry.confirmedCid ?? null;
  const lastSavedRevision = entry.lastSavedRevision ?? null;
  const outputCid = entry.outputCid ?? null;
  const isFinished =
    entry.phase === "succeeded" || entry.sessionStatus === "finished";

  if (entry.dirty === true) {
    return {
      kind: "dirty",
      label: "有未保存修改",
      sublabel: confirmedCid
        ? "内存存在未确认更改；此前已有本机确认保存"
        : "内存存在未确认更改",
      tone: "warning",
    };
  }

  if (hasDraft && (outputCid !== null || confirmedCid !== null)) {
    return {
      kind: "confirmed-with-draft",
      label: "已确认保存 · 含本机草稿",
      sublabel: "已确认成果与本机恢复草稿并存，草稿仅存本机",
      tone: "info",
    };
  }

  if (hasDraft) {
    return {
      kind: "draft-only",
      label: "仅有本机恢复草稿",
      sublabel: "尚无已确认输出；恢复草稿仅存本机",
      tone: "warning",
    };
  }

  if (outputCid !== null && isFinished) {
    if (entry.outputAvailable === false) {
      return {
        kind: "confirmed-local",
        label: "已确认输出（本机）",
        sublabel: "记录存在，但本机内容块当前不可取",
        tone: "warning",
      };
    }
    return {
      kind: "confirmed-local",
      label: "已确认输出（本机）",
      sublabel:
        entry.changedFromInput === false
          ? "与原输入一致；未自动推断源路径写回或独立发布"
          : "本机已确认输出；未自动推断源路径写回或独立发布",
      tone: "success",
    };
  }

  if (confirmedCid !== null || lastSavedRevision !== null) {
    return {
      kind: "confirmed-local",
      label: "已有确认保存（本机）",
      sublabel: "此前曾在本机确认保存，不冒充本次正常结束输出或已发布",
      tone: "info",
    };
  }

  if (isFinished) {
    return {
      kind: "no-confirmed-output",
      label: "无确认输出",
      sublabel: "正常结束但不代表产出了新成果",
      tone: "neutral",
    };
  }

  if (entry.dirty === false) {
    return {
      kind: "never-saved",
      label: "暂无未保存修改",
      sublabel: "当前无内存脏标记，不单独证明曾执行保存",
      tone: "neutral",
    };
  }

  return {
    kind: "unknown",
    label: "保存状态未知",
    sublabel: "未提供保存观测，不推断为已保存",
    tone: "neutral",
  };
}

export function isAttentionEntry(entry: RunEntry): boolean {
  return (
    entry.sessionStatus === "crashed" ||
    entry.sessionStatus === "interrupted" ||
    entry.sessionStatus === "disconnected" ||
    entry.phase === "failed"
  );
}

export function isHistoryEntry(entry: RunEntry): boolean {
  return (
    entry.phase === "succeeded" ||
    entry.phase === "failed" ||
    entry.phase === "cancelled"
  );
}

export function isActiveEntry(entry: RunEntry): boolean {
  return !isHistoryEntry(entry) && !isAttentionEntry(entry);
}

export function matchesRunScope(entry: RunEntry, scope: RunScope): boolean {
  if (scope === "all") return true;
  if (scope === "attention") return isAttentionEntry(entry);
  if (scope === "history") return isHistoryEntry(entry);
  return isActiveEntry(entry);
}

export function computeLoadedSampleCounts(
  items: readonly RunEntry[],
): RunsSampleCounts {
  let active = 0;
  let attention = 0;
  let history = 0;
  for (const item of items) {
    if (isActiveEntry(item)) active++;
    if (isAttentionEntry(item)) attention++;
    if (isHistoryEntry(item)) history++;
  }
  return {
    all: items.length,
    active,
    attention,
    history,
    scope: "loaded-sample",
  };
}

export function sessionPrimaryTitle(entry: RunEntry): string {
  const title = entry.appTitle?.trim();
  return title && title.length > 0 ? title : "应用名称未提供";
}

export function sessionSourceLabel(entry: RunEntry): string | null {
  const swarm = entry.sourceSwarm?.trim() || null;
  const path = entry.sourcePath?.trim() || null;
  if (swarm && path) return `${swarm} · ${path}`;
  if (swarm) return swarm;
  if (path) return path;
  const target = entry.sourceTarget?.trim() || null;
  return target;
}

export function sessionSecondaryContext(entry: RunEntry): string | null {
  const content = entry.contentTitle?.trim() || null;
  const source = sessionSourceLabel(entry);
  if (content && source) return `${content} · ${source}`;
  if (content) return content;
  if (source) return source;
  if (entry.inputCid) return "来源未知";
  return null;
}

export interface LaunchCommandDisplay {
  readonly preview: string;
  readonly full: string;
  readonly argsRecorded: boolean;
}

export function formatLaunchCommand(entry: RunEntry): LaunchCommandDisplay {
  const isOpen =
    entry.origin === "open" ||
    Boolean(entry.sourceTarget || entry.sourcePath || entry.inputCid);

  let basePreview: string;
  let baseFull: string;

  if (isOpen) {
    const target = entry.sourceTarget?.trim() || null;
    const swarm = entry.sourceSwarm?.trim() || null;
    const rawPath = entry.sourcePath?.trim() || null;
    const cleanPath = rawPath ? rawPath.replace(/^\/+/, "") : null;
    const inputCid = entry.inputCid?.trim() || null;

    if (target) {
      basePreview = `ipab open ${target}`;
      baseFull = `ipab open ${target}`;
    } else if (swarm && cleanPath) {
      basePreview = `ipab open ${swarm}/${cleanPath}`;
      baseFull = `ipab open ${swarm}/${cleanPath}`;
    } else if (rawPath) {
      basePreview = `ipab open ${rawPath}`;
      baseFull = `ipab open ${rawPath}`;
    } else if (inputCid) {
      basePreview = `ipab open ${shortCid(inputCid)}`;
      baseFull = `ipab open ${inputCid}`;
    } else {
      basePreview = "ipab open <target>";
      baseFull = "ipab open <target>";
    }
  } else {
    const appTitle = entry.appTitle?.trim() || null;
    const appCid = entry.appCid?.trim() || null;

    if (appTitle === "@ipab/system-console") {
      basePreview = "ipab exec builtin://console";
      baseFull = "ipab exec builtin://console";
    } else if (appTitle) {
      basePreview = `ipab exec ${appTitle}`;
      baseFull = `ipab exec ${appTitle}`;
    } else if (appCid) {
      basePreview = `ipab exec ${shortCid(appCid)}`;
      baseFull = `ipab exec ${appCid}`;
    } else {
      basePreview = "ipab exec <app>";
      baseFull = "ipab exec <app>";
    }
  }

  const argsRecorded =
    entry.launchArgs !== null && entry.launchArgs !== undefined;
  const argsText =
    argsRecorded && entry.launchArgs.length > 0
      ? entry.launchArgsText?.trim() || entry.launchArgs.join(" ")
      : "";

  return {
    preview: argsText ? `${basePreview} ${argsText}` : basePreview,
    full: argsText ? `${baseFull} ${argsText}` : baseFull,
    argsRecorded,
  };
}

export function shortSessionIdentifier(entry: RunEntry): string | null {
  const raw = entry.sessionId ?? entry.runId;
  if (!raw) return null;
  return raw.length <= 12 ? raw : `…${raw.slice(-6)}`;
}

export function buildDisambiguatorMap(
  items: readonly RunEntry[],
): ReadonlyMap<string, string> {
  const groups = new Map<string, RunEntry[]>();
  for (const item of items) {
    const signature = [
      sessionPrimaryTitle(item),
      sessionSecondaryContext(item) ?? "",
      item.launchArgsText ?? "",
    ].join("\0");
    const bucket = groups.get(signature);
    if (bucket) {
      bucket.push(item);
    } else {
      groups.set(signature, [item]);
    }
  }
  const map = new Map<string, string>();
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    for (const item of bucket) {
      const id = shortSessionIdentifier(item);
      if (id) map.set(item.key, id);
    }
  }
  return map;
}

export function matchesSessionQuery(entry: RunEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const fields = [
    entry.appTitle,
    entry.contentTitle,
    entry.sourceSwarm,
    entry.sourcePath,
    entry.sourceTarget,
    entry.launchArgsText,
    entry.note,
    entry.runId,
    entry.sessionId,
  ];
  return fields.some((field) => field?.toLowerCase().includes(q) ?? false);
}

export function sessionNoteEventActionLabel(
  event: SessionNoteEvent,
): "设置" | "修改" | "清空" {
  if (event.nextNote === null) return "清空";
  if (event.previousNote === null) return "设置";
  return "修改";
}

export interface NoteVersionConflictInfo {
  readonly currentNote: string | null;
  readonly currentNoteUpdatedAt: string | null;
  readonly currentNoteVersion: number;
}

export function extractNoteVersionConflict(
  cause: unknown,
): NoteVersionConflictInfo | null {
  if (!cause || typeof cause !== "object") return null;
  const err = cause as { code?: unknown; details?: unknown };
  if (err.code !== "NOTE_VERSION_CONFLICT") return null;
  if (!err.details || typeof err.details !== "object") return null;
  const details = err.details as Record<string, unknown>;
  const version = details["currentNoteVersion"];
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0
  ) {
    return null;
  }
  const rawNote = details["currentNote"];
  const currentNote = typeof rawNote === "string" ? rawNote : null;
  const rawUpdatedAt = details["currentNoteUpdatedAt"];
  const currentNoteUpdatedAt =
    typeof rawUpdatedAt === "string" ? rawUpdatedAt : null;
  return {
    currentNote,
    currentNoteUpdatedAt,
    currentNoteVersion: version,
  };
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "时间未知";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "时间未知";
  const diffSec = Math.floor((nowMs - parsed) / 1000);
  if (diffSec < 0) return formatExactTimestamp(iso);
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays} 天前`;
  return new Date(parsed).toLocaleDateString();
}

export function formatExactTimestamp(iso: string | null | undefined): string {
  if (!iso) return "未记录";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "未记录";
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    }).format(new Date(parsed));
  } catch {
    return new Date(parsed).toISOString();
  }
}

export function formatSessionDuration(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
): string | null {
  if (!startedAt || !endedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  const totalSec = Math.round((end - start) / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours} 小时 ${remMin} 分钟` : `${hours} 小时`;
}

export function retentionStateLabel(state: string | null | undefined): string {
  switch (state) {
    case "active-execution":
      return "执行期本机保护中";
    case "retained":
      return "已在本机保留";
    case "releasing":
      return "正在释放本机保留";
    case "pending":
      return "保留状态待确认";
    case "none":
      return "无本机长期保留";
    default:
      return "保留状态未知";
  }
}

export function isNormalCloseAction(action: ConsoleCloseAction): boolean {
  return action === "close" || action === "cleanup";
}

export function isForceOrCleanupAction(action: ConsoleCloseAction): boolean {
  return (
    action === "kill" || action === "remove" || action === "remove-with-output"
  );
}

export function isDangerousCloseAction(action: ConsoleCloseAction): boolean {
  return action === "kill" || action === "remove-with-output";
}

export function closeActionDefaultLabel(action: ConsoleCloseAction): string {
  switch (action) {
    case "close":
      return "关闭";
    case "cleanup":
      return "归档残留记录";
    case "kill":
      return "强制终止";
    case "remove":
      return "仅移除记录";
    case "remove-with-output":
      return "移除记录并删除输出";
  }
}

export function closeActionModalTitle(action: ConsoleCloseAction): string {
  switch (action) {
    case "close":
      return "确认：关闭会话（协商退出）";
    case "cleanup":
      return "确认：归档残留记录";
    case "kill":
      return "确认：强制终止会话";
    case "remove":
      return "确认：仅移除记录";
    case "remove-with-output":
      return "确认：移除记录并删除输出";
  }
}

export function closeActionConfirmButtonLabel(
  action: ConsoleCloseAction,
): string {
  switch (action) {
    case "close":
      return "确认关闭会话";
    case "cleanup":
      return "确认归档残留记录";
    case "kill":
      return "确认强制终止";
    case "remove":
      return "确认仅移除记录";
    case "remove-with-output":
      return "确认删除输出";
  }
}

export function closeActionDefaultConsequence(
  action: ConsoleCloseAction,
): string {
  switch (action) {
    case "close":
      return "将向应用发送预先退出通知，由应用自行决定如何安全收尾（例如暂存本机草稿或拒绝关闭）；绝不自动发布，也不会在失败或超时时自动强杀。";
    case "cleanup":
      return "归档已退出进程的异常残留会话记录，不发送进程终止信号。";
    case "kill":
      return "将直接终止底层进程树，未保存改动可能丢失，会话状态变为 interrupted；此前已保存的 Swarm Target 内容不受影响。";
    case "remove":
      return "仅移除本机历史记录、日志与内部 retention，严格保留 local Swarm 上的输出文件与内容。";
    case "remove-with-output":
      return "在通过路径/CID 一致性与跨会话引用守卫校验后，先删除 local Swarm 上的输出路径，再移除本机历史记录（不可撤销）。";
  }
}

export function outputGuardStatusLabel(
  status: OutputGuardAssessment["status"],
): string {
  switch (status) {
    case "safe":
      return "守卫校验通过";
    case "protected":
      return "存在跨会话或历史引用（已保护）";
    case "modified":
      return "输出内容已变更（已拦截）";
    case "missing":
      return "输出路径不存在（已拦截）";
  }
}

export function extractConsoleErrorCode(cause: unknown): string | null {
  if (cause && typeof cause === "object" && "code" in cause) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("CONSOLE_")) {
      return code;
    }
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.includes("CONSOLE_STALE_TARGET")) return "CONSOLE_STALE_TARGET";
  if (message.includes("CONSOLE_CONFIRMATION_EXPIRED")) {
    return "CONSOLE_CONFIRMATION_EXPIRED";
  }
  if (message.includes("CONSOLE_FORBIDDEN")) return "CONSOLE_FORBIDDEN";
  return null;
}

export interface CloseFactRow {
  readonly label: string;
  readonly detail: string;
  readonly tone: StatusTone;
}

export interface CloseNegotiationFactRow extends CloseFactRow {
  readonly outcome: ShutdownNegotiationOutcome | null;
  readonly appReason: string | null;
  readonly appCode: string | null;
  readonly timeoutPhase: "negotiation_response" | "process_exit" | null;
  readonly usedLegacyFallback: boolean;
  readonly outputCid: string | null;
}

export interface CloseCleanupFactRow extends CloseFactRow {
  readonly blockingRefs: readonly string[];
  readonly suggestRemoveOnly: boolean;
}

export function closeOperationStatusLabel(
  status: CloseOperationResponse["status"],
  negotiation?: ShutdownNegotiationDetail | null,
): { readonly label: string; readonly tone: StatusTone } {
  switch (status) {
    case "completed":
      return { label: "已完成", tone: "success" };
    case "rejected":
      return { label: "应用拒绝退出", tone: "warning" };
    case "timed_out":
      return { label: "等待退出超时", tone: "warning" };
    case "failed":
      if (negotiation?.outcome === "exited_abnormally") {
        return { label: "进程异常退出", tone: "danger" };
      }
      return { label: "操作失败", tone: "danger" };
    case "uncertain":
      return { label: "结果未确认", tone: "warning" };
    case "closing":
      return { label: "执行中", tone: "info" };
  }
}

export function describeNegotiationFact(
  op: CloseOperationResponse,
): CloseNegotiationFactRow {
  const neg = op.negotiation ?? null;

  if (
    op.action === "remove" ||
    op.action === "remove-with-output" ||
    op.action === "cleanup"
  ) {
    return {
      label: "无需协商",
      detail:
        op.action === "cleanup"
          ? "残留记录归档不发送应用协商退出通知"
          : "终态清理操作不涉及应用协商退出",
      tone: "neutral",
      outcome: null,
      appReason: null,
      appCode: null,
      timeoutPhase: null,
      usedLegacyFallback: false,
      outputCid: op.outputCid,
    };
  }

  if (op.action === "kill") {
    return {
      label: "强制终止（跳过协商）",
      detail: op.processExited
        ? "已按显式请求直接终止底层进程树，未经过应用协商退出"
        : (op.error ?? "强制终止尚未确认底层进程退出，请刷新核验状态"),
      tone: op.processExited ? "warning" : "danger",
      outcome: neg?.outcome ?? null,
      appReason: neg?.appReason ?? null,
      appCode: neg?.appCode ?? null,
      timeoutPhase: null,
      usedLegacyFallback: false,
      outputCid: op.outputCid,
    };
  }

  const outcome: ShutdownNegotiationOutcome | null =
    neg?.outcome ??
    (op.status === "rejected"
      ? "rejected"
      : op.status === "timed_out"
        ? "timed_out"
        : op.status === "completed" && op.processExited
          ? "exited_gracefully"
          : op.status === "failed"
            ? "exited_abnormally"
            : null);

  if (outcome === "exited_gracefully") {
    const usedLegacyFallback = Boolean(neg?.usedLegacyFallback);
    const appReason = neg?.appReason ?? null;
    const baseDetail = appReason
      ? appReason
      : usedLegacyFallback
        ? "应用未注册协商处理器，已通过兼容模式关闭"
        : "应用已完成安全收尾并优雅退出";
    const detail =
      usedLegacyFallback && appReason
        ? `${baseDetail}（兼容模式关闭）`
        : baseDetail;
    return {
      label: "已优雅退出",
      detail,
      tone: "success",
      outcome,
      appReason,
      appCode: neg?.appCode ?? null,
      timeoutPhase: null,
      usedLegacyFallback,
      outputCid: op.outputCid,
    };
  }

  if (outcome === "rejected") {
    const appReason = neg?.appReason ?? op.error ?? null;
    const detail = appReason
      ? `${appReason} — 会话仍在运行，未丢失数据、未强杀`
      : "应用当前拒绝退出 — 会话仍在运行，未丢失数据、未强杀";
    return {
      label: "应用拒绝退出",
      detail,
      tone: "warning",
      outcome,
      appReason,
      appCode: neg?.appCode ?? null,
      timeoutPhase: null,
      usedLegacyFallback: Boolean(neg?.usedLegacyFallback),
      outputCid: op.outputCid,
    };
  }

  if (outcome === "timed_out") {
    const timeoutPhase = neg?.timeoutPhase ?? null;
    const phaseDetail =
      timeoutPhase === "negotiation_response"
        ? "应用未在宽限期内响应协商请求；宿主未自动升级为强制终止，请刷新核验状态、回到应用或重试关闭。"
        : timeoutPhase === "process_exit"
          ? "应用已接受关闭，但进程未在宽限期内退出；宿主未自动升级为强制终止，请刷新核验状态或显式强制终止。"
          : "等待应用退出超时；宿主未自动升级为强制终止，请刷新核验状态。";
    return {
      label: "等待退出超时（未强杀）",
      detail: neg?.appReason
        ? `${neg.appReason} — ${phaseDetail}`
        : phaseDetail,
      tone: "warning",
      outcome,
      appReason: neg?.appReason ?? null,
      appCode: neg?.appCode ?? null,
      timeoutPhase,
      usedLegacyFallback: Boolean(neg?.usedLegacyFallback),
      outputCid: op.outputCid,
    };
  }

  if (outcome === "exited_abnormally") {
    const exitMeta: string[] = [];
    if (neg?.exitCode !== null && neg?.exitCode !== undefined) {
      exitMeta.push(`exit=${String(neg.exitCode)}`);
    }
    if (neg?.signal) {
      exitMeta.push(`signal=${neg.signal}`);
    }
    const metaSuffix = exitMeta.length > 0 ? `（${exitMeta.join(" · ")}）` : "";
    const reasonText = neg?.appReason ?? op.error ?? null;
    const detail = reasonText
      ? `进程异常退出${metaSuffix}：${reasonText}`
      : `进程非正常终止${metaSuffix}`;
    return {
      label: "进程异常退出",
      detail,
      tone: "danger",
      outcome,
      appReason: neg?.appReason ?? null,
      appCode: neg?.appCode ?? null,
      timeoutPhase: null,
      usedLegacyFallback: Boolean(neg?.usedLegacyFallback),
      outputCid: op.outputCid,
    };
  }

  if (op.status === "closing") {
    return {
      label: "协商进行中",
      detail: "正在等待应用响应协商请求或完成退出…",
      tone: "info",
      outcome: null,
      appReason: neg?.appReason ?? null,
      appCode: neg?.appCode ?? null,
      timeoutPhase: null,
      usedLegacyFallback: false,
      outputCid: op.outputCid,
    };
  }

  return {
    label: "协商结果未确认",
    detail: op.error ?? "连接中断或状态未确认，请刷新核验状态，切勿静默重放",
    tone: "warning",
    outcome: null,
    appReason: neg?.appReason ?? null,
    appCode: neg?.appCode ?? null,
    timeoutPhase: null,
    usedLegacyFallback: false,
    outputCid: op.outputCid,
  };
}

export function describeProcessExitFact(
  op: CloseOperationResponse,
): CloseFactRow {
  const neg = op.negotiation ?? null;

  if (op.action === "remove" || op.action === "remove-with-output") {
    return {
      label: "目标已是终态（无存活进程）",
      detail: "终态清理操作不涉及存活进程终止",
      tone: "neutral",
    };
  }
  if (op.action === "kill" && op.processExited) {
    return {
      label: "进程已强制终止",
      detail: "已确认底层进程退出（状态迁移为 interrupted）",
      tone: "success",
    };
  }
  if (
    neg?.outcome === "exited_abnormally" ||
    (op.status === "failed" && op.processExited)
  ) {
    const parts: string[] = [];
    if (neg?.exitCode !== null && neg?.exitCode !== undefined) {
      parts.push(`exit=${String(neg.exitCode)}`);
    }
    if (neg?.signal) {
      parts.push(`signal=${neg.signal}`);
    }
    return {
      label: "进程异常终止",
      detail:
        parts.length > 0
          ? `底层进程异常退出（${parts.join(" · ")}）`
          : (op.error ?? "底层进程异常退出"),
      tone: "danger",
    };
  }
  if (op.processExited) {
    const exitSuffix =
      neg?.exitCode !== null && neg?.exitCode !== undefined
        ? `（exit=${String(neg.exitCode)}）`
        : "";
    return {
      label: "已确认进程退出",
      detail: `底层进程已确认退出${exitSuffix}`,
      tone: "success",
    };
  }
  if (op.status === "rejected" || neg?.outcome === "rejected") {
    return {
      label: "进程仍在运行",
      detail: "应用拒绝退出，底层进程保持运行",
      tone: "neutral",
    };
  }
  if (op.status === "timed_out" || neg?.outcome === "timed_out") {
    return {
      label: "退出未确认（进程可能仍在运行）",
      detail: "宽限期内未观测到进程退出，宿主未自动强杀",
      tone: "warning",
    };
  }
  if (op.status === "uncertain") {
    return {
      label: "进程退出未确认",
      detail: "尚未确认底层进程是否退出，请刷新核验状态",
      tone: "warning",
    };
  }
  if (op.status === "closing") {
    return {
      label: "等待进程退出",
      detail: "正在等待底层进程完成收尾并退出",
      tone: "info",
    };
  }
  return {
    label: "进程仍存活 / 尚未确认退出",
    detail: "底层进程尚未确认退出",
    tone: "danger",
  };
}

export function describeCleanupFact(
  op: CloseOperationResponse,
): CloseCleanupFactRow {
  const isCleanupAction =
    op.action === "remove" ||
    op.action === "remove-with-output" ||
    op.recordRemoved !== undefined ||
    op.outputCleanup !== undefined;

  if (!isCleanupAction) {
    return {
      label: "未请求清理",
      detail: "本机记录与 local Swarm 输出保持原状",
      tone: "neutral",
      blockingRefs: [],
      suggestRemoveOnly: false,
    };
  }

  const recordPart =
    op.recordRemoved === true
      ? "本机历史与内部 retention 已移除"
      : op.recordRemoved === false
        ? "本机记录未移除"
        : "本机记录清理状态未知";

  const cleanup = op.outputCleanup;
  if (!cleanup) {
    return {
      label: recordPart,
      detail:
        op.status === "uncertain"
          ? "连接中断或状态未确认，请刷新核验记录与输出状态"
          : recordPart,
      tone:
        op.status === "uncertain"
          ? "warning"
          : op.recordRemoved
            ? "success"
            : "danger",
      blockingRefs: [],
      suggestRemoveOnly: false,
    };
  }

  const pathSuffix = cleanup.path ? `（${cleanup.path}）` : "";

  switch (cleanup.status) {
    case "not-requested":
      return {
        label: `${recordPart} · local Swarm 输出已保留`,
        detail: `${recordPart}；local Swarm 输出已保留${pathSuffix}`,
        tone: op.recordRemoved ? "success" : "warning",
        blockingRefs: [],
        suggestRemoveOnly: false,
      };
    case "deleted":
      return {
        label: op.recordRemoved
          ? "本机记录与 local Swarm 输出均已删除"
          : "local Swarm 输出已删除，但本机记录未移除",
        detail: `${recordPart}；local Swarm 输出已删除${pathSuffix}`,
        tone: op.recordRemoved ? "success" : "danger",
        blockingRefs: [],
        suggestRemoveOnly: false,
      };
    case "missing":
    case "modified":
    case "protected":
      return {
        label: `守卫已拦截（${cleanup.status}）· ${recordPart}`,
        detail: `${cleanup.reason ?? "输出未通过安全守卫校验，已拒绝删除。"} 建议改用「仅移除记录」。`,
        tone: "danger",
        blockingRefs: cleanup.blockingRefs ?? [],
        suggestRemoveOnly: true,
      };
    case "failed":
      return {
        label: `输出删除失败 · ${recordPart}`,
        detail: cleanup.reason ?? "删除 local Swarm 输出失败，请检查原因后重试",
        tone: "danger",
        blockingRefs: cleanup.blockingRefs ?? [],
        suggestRemoveOnly: false,
      };
  }
}
