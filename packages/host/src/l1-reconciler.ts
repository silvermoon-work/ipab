import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  KernelApiError,
  type Cursor,
  type Exit,
  type KernelClient,
  type KernelSseEvent,
  type Process,
  type Snapshot,
} from "@ipab/kernel-client";
import { inspectKernel, MAIN_ROOT_ID } from "./kernel-abi.js";
import type { L1Store, OwnerKind, RunRecord } from "./l1-store.js";

export const IPAB_RUN_ID_FLAG = "--ipab-run-id=";
export const IPAB_ACTIVITY_ID_FLAG = "--ipab-activity-id=";

export interface ParsedCursor {
  readonly boot: string;
  readonly seq: bigint;
  readonly raw: Cursor;
}

export interface LaunchMarkers {
  readonly runId: string | null;
  readonly activityId: string | null;
  readonly baseArgv: readonly string[];
}

export interface LaunchWithIntentInput {
  readonly runId?: string;
  readonly ownerKind: OwnerKind;
  readonly ownerId: string;
  readonly runGeneration: number;
  readonly appCid: string;
  readonly baseArgv: readonly string[];
  readonly activityId?: string;
  readonly grantId?: string | null;
  readonly approvedEpoch: string;
  readonly approvedBarrier: string;
  readonly kernelBoot?: string | null;
}

export interface LaunchWithIntentResult {
  readonly run: RunRecord;
  readonly snapshot: Snapshot | null;
  readonly startUnknown: boolean;
}

export interface ReconcileSnapshotSummary {
  readonly boot: string;
  readonly minCursor: Cursor;
  readonly bootChanged: boolean;
  readonly matchedRunIds: readonly string[];
  readonly recoveredStartUnknownIds: readonly string[];
  readonly deduplicatedSessionIds: readonly string[];
  readonly exitedRunIds: readonly string[];
  readonly lostRunIds: readonly string[];
  readonly unmanagedProcesses: readonly Process[];
}

export interface L1ReconcilerOptions {
  readonly store: L1Store;
  readonly client: Pick<KernelClient, "kernel" | "session" | "subscribeEvents">;
  readonly reconcileIntervalMs?: number;
  readonly reconnectDelayMs?: number;
  readonly maxSnapshotRetries?: number;
  readonly onReconciled?: (summary: ReconcileSnapshotSummary) => void;
  readonly onRunExited?: (run: RunRecord) => void;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const DEFAULT_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_SNAPSHOT_RETRIES = 5;

export function argvEquals(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await delay(ms, undefined, signal ? { signal } : undefined);
}

/**
 * Parse a kernel ABI §3 `Cursor` (`<boot UUID>:<U64>`).
 */
export function parseCursor(cursor: Cursor): ParsedCursor {
  const idx = cursor.lastIndexOf(":");
  if (idx <= 0 || idx === cursor.length - 1) {
    throw new Error(`Invalid kernel cursor format: "${cursor}".`);
  }
  const boot = cursor.slice(0, idx);
  const seqStr = cursor.slice(idx + 1);
  if (!/^(0|[1-9]\d*)$/.test(seqStr)) {
    throw new Error(`Invalid kernel cursor sequence: "${cursor}".`);
  }
  return { boot, seq: BigInt(seqStr), raw: cursor };
}

/**
 * Return the minimum cursor between two cursors from the same kernel `boot`.
 */
export function minCursor(a: Cursor, b: Cursor): Cursor {
  const pa = parseCursor(a);
  const pb = parseCursor(b);
  if (pa.boot !== pb.boot) {
    throw new Error(
      `Cannot compare cursors across different kernel boots ("${pa.boot}" vs "${pb.boot}").`,
    );
  }
  return pa.seq <= pb.seq ? pa.raw : pb.raw;
}

/**
 * Append non-secret L1 launch markers (`--ipab-run-id=<uuid>`, and for interactive apps `--ipab-activity-id=<uuid>`).
 */
export function buildLaunchArgv(input: {
  baseArgv: readonly string[];
  runId: string;
  activityId?: string;
}): string[] {
  const argv = [...input.baseArgv, `${IPAB_RUN_ID_FLAG}${input.runId}`];
  if (input.activityId !== undefined) {
    argv.push(`${IPAB_ACTIVITY_ID_FLAG}${input.activityId}`);
  }
  return argv;
}

/**
 * Extract `--ipab-run-id` and `--ipab-activity-id` markers from a process's `argv`.
 */
export function parseLaunchMarkers(argv: readonly string[]): LaunchMarkers {
  let runId: string | null = null;
  let activityId: string | null = null;
  const baseArgv: string[] = [];

  for (const arg of argv) {
    if (arg.startsWith(IPAB_RUN_ID_FLAG) && runId === null) {
      const value = arg.slice(IPAB_RUN_ID_FLAG.length);
      if (value.length > 0) {
        runId = value;
        continue;
      }
    }
    if (arg.startsWith(IPAB_ACTIVITY_ID_FLAG) && activityId === null) {
      const value = arg.slice(IPAB_ACTIVITY_ID_FLAG.length);
      if (value.length > 0) {
        activityId = value;
        continue;
      }
    }
    baseArgv.push(arg);
  }

  return { runId, activityId, baseArgv };
}

function exitFieldsFromKernel(exit: Exit): {
  exitKind: string;
  exitCode: number | null;
  exitSignal: number | null;
} {
  switch (exit.kind) {
    case "code":
      return { exitKind: "code", exitCode: exit.code, exitSignal: null };
    case "signal":
      return { exitKind: "signal", exitCode: null, exitSignal: exit.signal };
    case "killed":
      return { exitKind: "killed", exitCode: null, exitSignal: null };
    case "unknown":
      return { exitKind: "unknown", exitCode: null, exitSignal: null };
  }
}

function applyProcessStateToRun(
  store: L1Store,
  run: RunRecord,
  boot: string,
  proc: Process,
): RunRecord {
  const preserveBlockedTrust = run.status === "blocked_trust";
  const preserveStoppingShutdown =
    run.ownerKind === "activity" &&
    run.status === "stopping" &&
    run.stopIntent === "shutdown";
  if (proc.state.kind === "running") {
    return store.updateRun(run.runId, {
      kernelBoot: boot,
      sessionId: proc.sessionId,
      status: preserveBlockedTrust
        ? "blocked_trust"
        : preserveStoppingShutdown
          ? "stopping"
          : "running",
      startedAt: proc.startedAt,
    });
  }
  if (proc.state.kind === "stopping") {
    return store.updateRun(run.runId, {
      kernelBoot: boot,
      sessionId: proc.sessionId,
      status: preserveBlockedTrust ? "blocked_trust" : "stopping",
      startedAt: proc.startedAt,
    });
  }
  const exitFields = exitFieldsFromKernel(proc.state.exit);
  return store.updateRun(run.runId, {
    kernelBoot: boot,
    sessionId: proc.sessionId,
    status: "exited",
    startedAt: proc.startedAt,
    endedAt: proc.state.endedAt,
    exitKind: exitFields.exitKind,
    exitCode: exitFields.exitCode,
    exitSignal: exitFields.exitSignal,
  });
}

/**
 * Wait for an L0 session that acknowledged `stop`/`kill` (ABI §5 returns `stopping`
 * immediately) to reach OS-confirmed `exited` state (or tombstone eviction `session.notFound`).
 */
export async function waitForSessionExit(
  client: Pick<KernelClient, "session">,
  sessionId: string,
  options: { signal?: AbortSignal; maxWaitMs?: number; pollMs?: number } = {},
): Promise<void> {
  const maxWaitMs = options.maxWaitMs ?? 10_000;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + maxWaitMs;
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) return;
    try {
      const snap = await client.session.inspect({ sessionId }, callOpts);
      if (snap.process.state.kind === "exited") {
        return;
      }
    } catch (err) {
      if (err instanceof KernelApiError && err.code === "session.notFound") {
        return;
      }
      throw err;
    }
    try {
      await defaultSleep(pollMs, options.signal);
    } catch {
      return;
    }
  }
}

/**
 * Write a durable `LaunchIntent` to `l1-store` BEFORE invoking `session.start`.
 * Injects `--ipab-run-id=<uuid>` (and `--ipab-activity-id=<uuid>` for activities).
 * If the `session.start` response is lost due to transport/timeout, marks the run `start_unknown`
 * so the next snapshot reconciliation can recover or attribute it cleanly.
 */
export async function launchWithIntent(
  store: L1Store,
  client: Pick<KernelClient, "session">,
  input: LaunchWithIntentInput,
  options: { signal?: AbortSignal } = {},
): Promise<LaunchWithIntentResult> {
  options.signal?.throwIfAborted();
  const runId = input.runId ?? randomUUID();
  const fullArgv = buildLaunchArgv({
    baseArgv: input.baseArgv,
    runId,
    ...(input.activityId !== undefined ? { activityId: input.activityId } : {}),
  });

  const intentRun = store.createRunIntent({
    runId,
    ownerKind: input.ownerKind,
    ownerId: input.ownerId,
    runGeneration: input.runGeneration,
    appCid: input.appCid,
    argv: fullArgv,
    grantId: input.grantId ?? null,
    approvedEpoch: input.approvedEpoch,
    approvedBarrier: input.approvedBarrier,
    kernelBoot: input.kernelBoot ?? null,
  });

  try {
    const snapshot = await client.session.start(
      { appCid: input.appCid, argv: fullArgv },
      options.signal ? { signal: options.signal } : undefined,
    );
    const boot = parseCursor(snapshot.cursor).boot;
    const updated = applyProcessStateToRun(
      store,
      intentRun,
      boot,
      snapshot.process,
    );
    return { run: updated, snapshot, startUnknown: false };
  } catch (err) {
    if (err instanceof KernelApiError) {
      // Deterministic kernel rejection: process was definitely not started.
      store.updateRun(runId, {
        status: "exited",
        exitKind: "unknown",
        exitAttribution: `start_rejected:${err.code}`,
      });
      throw err;
    }
    // Transport / timeout failure: L0 may have started the process before response arrived.
    const unknownRun = store.updateRun(runId, {
      status: "start_unknown",
      exitAttribution: "start_response_lost",
    });
    return { run: unknownRun, snapshot: null, startUnknown: true };
  }
}

/**
 * Execute a full Snapshot + Cursor reconciliation:
 * 1. Fetch `kernel.inspect` + `session.list` verifying identical `boot` UUID.
 * 2. Compute `minCursor` watermark.
 * 3. Detect `boot` change and mark prior-boot active runs as `lost`.
 * 4. Merge each L0 process by `(sessionId, runId, appCid, exactArgv)`, isolating unknown processes,
 *    deduplicating multiple managed instances per logical owner, and marking missing tombstones `lost`.
 * 5. Atomically persist `(kernelBoot, lastCursor)` to `workspace`.
 */
export async function reconcileSnapshot(
  store: L1Store,
  client: Pick<KernelClient, "kernel" | "session">,
  options: {
    maxSnapshotRetries?: number;
    signal?: AbortSignal;
    expectedBoot?: string;
  } = {},
): Promise<ReconcileSnapshotSummary> {
  const maxRetries = options.maxSnapshotRetries ?? DEFAULT_MAX_SNAPSHOT_RETRIES;
  const callOpts = options.signal ? { signal: options.signal } : undefined;

  let boot: string | null = null;
  let watermark: Cursor | null = null;
  let processes: Process[] = [];

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    options.signal?.throwIfAborted();
    const [info, list] = await Promise.all([
      inspectKernel(client, callOpts),
      client.session.list(callOpts),
    ]);
    const inspectCursor = parseCursor(info.cursor);
    const listCursor = parseCursor(list.cursor);
    if (inspectCursor.boot === listCursor.boot) {
      boot = inspectCursor.boot;
      watermark = minCursor(info.cursor, list.cursor);
      processes = list.processes;
      break;
    }
  }

  options.signal?.throwIfAborted();
  if (boot === null || watermark === null) {
    throw new Error(
      `Failed to capture consistent kernel snapshot within ${String(maxRetries)} attempts (kernel boot changed continuously).`,
    );
  }
  if (options.expectedBoot !== undefined && boot !== options.expectedBoot) {
    throw new Error("Kernel boot changed during recovery.");
  }

  const matchedRunIds: string[] = [];
  const recoveredStartUnknownIds: string[] = [];
  const exitedRunIds: string[] = [];
  const lostRunIds: string[] = [];
  const unmanagedProcesses: Process[] = [];
  const sessionsToKill: string[] = [];
  let bootChanged = false;

  const activeByOwner = new Map<string, { run: RunRecord; proc: Process }[]>();

  store.transaction(() => {
    const workspace = store.getWorkspace();
    const priorBoot = workspace?.kernelBoot ?? null;
    if (priorBoot !== null && priorBoot !== boot) {
      bootChanged = true;
    }

    const staleRuns = store.listRuns({
      statuses: ["intent", "starting", "running", "stopping", "start_unknown"],
    });
    for (const run of staleRuns) {
      const belongsToOldBoot =
        (run.kernelBoot !== null && run.kernelBoot !== boot) ||
        (priorBoot !== null && priorBoot !== boot && run.kernelBoot === null);
      if (!belongsToOldBoot) continue;

      bootChanged = true;
      store.updateRun(run.runId, {
        status: "lost",
        exitKind: "unknown",
        exitAttribution: "kernel_boot_changed",
      });
      lostRunIds.push(run.runId);

      if (run.ownerKind === "service") {
        const runtime = store.getServiceRuntime(run.ownerId);
        if (
          runtime &&
          runtime.status !== "blocked_trust" &&
          runtime.status !== "failed"
        ) {
          store.updateServiceRuntime(run.ownerId, {
            status: "stopped",
            nextRetryAt: null,
          });
        }
      } else {
        const activity = store.getActivity(run.ownerId);
        if (activity) {
          store.updateActivity(activity.activityId, {
            lifecycle:
              activity.lifecycle === "blocked_trust"
                ? "blocked_trust"
                : "stopped",
            processState: "exited",
            operationState: "idle",
          });
        }
      }
    }

    const seenSessionIds = new Set<string>();
    const matchedRunIdSet = new Set<string>();

    for (const proc of processes) {
      seenSessionIds.add(proc.sessionId);
      const markers = parseLaunchMarkers(proc.argv);

      let candidate = store.findRunBySession(boot, proc.sessionId);
      if (!candidate && markers.runId !== null) {
        candidate = store.getRun(markers.runId);
      }

      // Strict exact-match verification: unknown or mismatched ownership is isolated, never adopted.
      if (
        !candidate ||
        candidate.appCid !== proc.appCid ||
        !argvEquals(candidate.argv, proc.argv) ||
        (candidate.sessionId !== null && candidate.sessionId !== proc.sessionId)
      ) {
        unmanagedProcesses.push(proc);
        continue;
      }

      const wasStartUnknown =
        candidate.status === "start_unknown" || candidate.status === "intent";
      const wasExited = candidate.status === "exited";
      const updated = applyProcessStateToRun(store, candidate, boot, proc);
      matchedRunIds.push(updated.runId);
      matchedRunIdSet.add(updated.runId);
      if (!wasExited && updated.status === "exited") {
        exitedRunIds.push(updated.runId);
      }
      if (wasStartUnknown && proc.state.kind !== "exited") {
        recoveredStartUnknownIds.push(updated.runId);
      }

      if (proc.state.kind === "running") {
        const ownerKey = `${updated.ownerKind}:${updated.ownerId}`;
        const listForOwner = activeByOwner.get(ownerKey) ?? [];
        listForOwner.push({ run: updated, proc });
        activeByOwner.set(ownerKey, listForOwner);
      }
    }

    // Deduplicate multiple active managed instances for the same logical owner.
    for (const instances of activeByOwner.values()) {
      if (instances.length <= 1) continue;
      instances.sort((a, b) => {
        if (b.run.runGeneration !== a.run.runGeneration) {
          return b.run.runGeneration - a.run.runGeneration;
        }
        return b.proc.startedAt.localeCompare(a.proc.startedAt);
      });
      // Keep instances[0], mark & schedule kill for duplicates.
      for (let i = 1; i < instances.length; i++) {
        const dup = instances[i]!;
        store.updateRun(dup.run.runId, {
          status: "stopping",
          stopIntent: "reconcile_dedup",
          exitAttribution: "duplicate_managed_instance",
        });
        sessionsToKill.push(dup.proc.sessionId);
      }
    }

    // Missing tombstones: runs bound to current boot that vanished from session.list.
    const currentActiveRuns = store.listRuns({
      statuses: ["starting", "running", "stopping"],
      kernelBoot: boot,
    });
    for (const run of currentActiveRuns) {
      if (matchedRunIdSet.has(run.runId)) continue;
      if (run.sessionId !== null && !seenSessionIds.has(run.sessionId)) {
        store.updateRun(run.runId, {
          status: "lost",
          exitKind: "unknown",
          exitAttribution: "tombstone_missing",
        });
        lostRunIds.push(run.runId);
      }
    }

    if (workspace) {
      store.updateWorkspaceState({
        kernelBoot: boot,
        lastCursor: watermark,
      });
    }
  });

  // Kill deduplicated excess managed instances outside the SQLite transaction.
  const deduplicatedSessionIds: string[] = [];
  for (const sessionId of sessionsToKill) {
    try {
      await client.session.kill({ sessionId }, callOpts);
      deduplicatedSessionIds.push(sessionId);
    } catch (err) {
      if (
        err instanceof KernelApiError &&
        (err.code === "session.notFound" || err.code === "session.notRunning")
      ) {
        continue;
      }
    }
  }

  return {
    boot,
    minCursor: watermark,
    bootChanged,
    matchedRunIds,
    recoveredStartUnknownIds,
    deduplicatedSessionIds,
    exitedRunIds,
    lostRunIds,
    unmanagedProcesses,
  };
}

/**
 * Continuous L1 Reconciler combining Snapshot + Cursor SSE streaming,
 * automatic `409 events.invalidCursor` recovery, and a 30-second periodic correction sweep.
 */
export class L1Reconciler {
  private readonly store: L1Store;
  private readonly client: Pick<
    KernelClient,
    "kernel" | "session" | "subscribeEvents"
  >;
  private readonly reconcileIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxSnapshotRetries: number;
  private readonly onReconciled:
    ((summary: ReconcileSnapshotSummary) => void) | undefined;
  private readonly onRunExited: ((run: RunRecord) => void) | undefined;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private abortController: AbortController | null = null;
  private backgroundTasks: Promise<void>[] = [];

  constructor(options: L1ReconcilerOptions) {
    this.store = options.store;
    this.client = options.client;
    this.reconcileIntervalMs =
      options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.reconnectDelayMs =
      options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.maxSnapshotRetries =
      options.maxSnapshotRetries ?? DEFAULT_MAX_SNAPSHOT_RETRIES;
    this.onReconciled = options.onReconciled;
    this.onRunExited = options.onRunExited;
    this.sleep = options.sleep ?? defaultSleep;
  }

  async reconcileOnce(
    signal?: AbortSignal,
    expectedBoot?: string,
  ): Promise<ReconcileSnapshotSummary> {
    const summary = await reconcileSnapshot(this.store, this.client, {
      maxSnapshotRetries: this.maxSnapshotRetries,
      ...(signal ? { signal } : {}),
      ...(expectedBoot !== undefined ? { expectedBoot } : {}),
    });
    if (this.onRunExited) {
      for (const runId of [...summary.exitedRunIds, ...summary.lostRunIds]) {
        const run = this.store.getRun(runId);
        if (run) {
          this.onRunExited(run);
        }
      }
    }
    this.onReconciled?.(summary);
    return summary;
  }

  async start(
    options: { expectedBoot?: string; signal?: AbortSignal } = {},
  ): Promise<ReconcileSnapshotSummary> {
    if (this.abortController) {
      throw new Error("L1Reconciler is already running.");
    }
    const ac = new AbortController();
    this.abortController = ac;
    let initial: ReconcileSnapshotSummary;
    try {
      const signal = options.signal
        ? AbortSignal.any([ac.signal, options.signal])
        : ac.signal;
      initial = await this.reconcileOnce(signal, options.expectedBoot);
      signal.throwIfAborted();
    } catch (error) {
      if (this.abortController === ac) this.abortController = null;
      throw error;
    }
    this.backgroundTasks = [
      this.runStreamLoop(ac.signal, initial.minCursor),
      this.runPeriodicSweepLoop(ac.signal),
    ];
    return initial;
  }

  async stop(): Promise<void> {
    const ac = this.abortController;
    if (!ac) return;
    this.abortController = null;
    ac.abort();
    await Promise.allSettled(this.backgroundTasks);
    this.backgroundTasks = [];
  }

  applyEvent(ev: KernelSseEvent): void {
    const cursor = parseCursor(ev.id);
    const exitedRun = this.store.transaction<RunRecord | null>(() => {
      let newlyExited: RunRecord | null = null;
      if (ev.event === "session.stateChanged") {
        const proc = ev.data;
        const markers = parseLaunchMarkers(proc.argv);
        let run = this.store.findRunBySession(cursor.boot, proc.sessionId);
        if (!run && markers.runId !== null) {
          run = this.store.getRun(markers.runId);
        }
        if (
          run &&
          run.appCid === proc.appCid &&
          argvEquals(run.argv, proc.argv) &&
          (run.sessionId === null || run.sessionId === proc.sessionId)
        ) {
          const wasExited = run.status === "exited";
          const updated = applyProcessStateToRun(
            this.store,
            run,
            cursor.boot,
            proc,
          );
          if (!wasExited && updated.status === "exited") {
            newlyExited = updated;
          }
        }
      }
      if (this.store.getWorkspace()) {
        this.store.updateWorkspaceState({
          kernelBoot: cursor.boot,
          lastCursor: ev.id,
        });
      }
      return newlyExited;
    });
    if (exitedRun) {
      this.onRunExited?.(exitedRun);
    }
  }

  private isAborted(signal: AbortSignal): boolean {
    return signal.aborted;
  }

  private async runStreamLoop(
    signal: AbortSignal,
    initialCursor: Cursor,
  ): Promise<void> {
    let cursor: Cursor = initialCursor;

    while (!this.isAborted(signal)) {
      try {
        for await (const ev of this.client.subscribeEvents({
          topics: ["session.stateChanged"],
          sessions: ["*"],
          roots: [MAIN_ROOT_ID],
          lastEventId: cursor,
          signal,
        })) {
          if (this.isAborted(signal)) break;
          this.applyEvent(ev);
          cursor = ev.id;
        }
      } catch (err) {
        if (this.isAborted(signal)) break;
        if (
          err instanceof KernelApiError &&
          err.code === "events.invalidCursor"
        ) {
          // 409 invalidCursor: immediately run full snapshot reconcile to obtain a fresh watermark.
          try {
            const fresh = await this.reconcileOnce(signal);
            cursor = fresh.minCursor;
          } catch {
            // Fall through to reconnect backoff.
          }
        }
      }

      if (this.isAborted(signal)) break;
      try {
        await this.sleep(this.reconnectDelayMs, signal);
      } catch {
        break;
      }
      if (this.isAborted(signal)) break;
    }
  }

  private async runPeriodicSweepLoop(signal: AbortSignal): Promise<void> {
    while (!this.isAborted(signal)) {
      try {
        await this.sleep(this.reconcileIntervalMs, signal);
      } catch {
        break;
      }
      if (this.isAborted(signal)) break;
      try {
        await this.reconcileOnce(signal);
      } catch {
        // Retry on next periodic sweep.
      }
    }
  }
}
