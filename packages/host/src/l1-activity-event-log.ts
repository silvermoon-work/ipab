import type {
  ActivityEventRecord,
  ActivityWaitInput,
  ActivityWaitResult,
} from "@ipab/host-client";
import type { AppendActivityEventResult, L1Store } from "./l1-store.js";

export const MAX_ACTIVITY_EVENT_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_ACTIVITY_WAIT_TIMEOUT_MS = 30_000;
export const MAX_ACTIVITY_WAIT_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_ACTIVITY_WAIT_MAX_BYTES = 1_048_576;
export const MAX_ACTIVITY_WAIT_PAGE_EVENTS = 500;

export class ActivityEventLogError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ActivityEventLogError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface AppendActivityEventInput {
  readonly activityId: string;
  readonly kind: "message" | "context";
  readonly payload: unknown;
  readonly submissionId?: string | null;
}

export interface L1ActivityEventLogOptions {
  readonly store: L1Store;
}

/**
 * Durable per-activity event log with race-free long-polling waiters.
 *
 * Implements check-then-register-waiter-then-recheck so an event written
 * concurrently with `wait()` can never be missed.
 */
export class L1ActivityEventLog {
  private readonly store: L1Store;
  private readonly waiters = new Map<
    string,
    Set<(disposed?: boolean) => void>
  >();
  private disposed = false;

  constructor(options: L1ActivityEventLogOptions) {
    this.store = options.store;
  }

  appendEvent(input: AppendActivityEventInput): AppendActivityEventResult {
    const activityId = input.activityId.trim();
    if (activityId.length === 0) {
      throw new ActivityEventLogError(
        "INVALID_INPUT",
        "activityId must be a non-empty string.",
      );
    }

    const activity = this.store.getActivity(activityId);
    if (!activity) {
      throw new ActivityEventLogError(
        "ACTIVITY_NOT_FOUND",
        `Activity "${activityId}" was not found.`,
      );
    }

    if (this.store.getActivityTerminalEvent(activityId) !== null) {
      throw new ActivityEventLogError(
        "ACTIVITY_NOT_RUNNING",
        `Activity "${activityId}" has already terminated.`,
      );
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(input.payload ?? null);
    } catch {
      throw new ActivityEventLogError(
        "INVALID_INPUT",
        "Event payload must be JSON-serializable.",
      );
    }
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_ACTIVITY_EVENT_PAYLOAD_BYTES) {
      throw new ActivityEventLogError(
        "PAYLOAD_TOO_LARGE",
        `Event payload (${byteLength} bytes) exceeds the ${MAX_ACTIVITY_EVENT_PAYLOAD_BYTES}-byte limit.`,
        {
          byteLength,
          maxBytes: MAX_ACTIVITY_EVENT_PAYLOAD_BYTES,
        },
      );
    }

    const result = this.store.appendActivityEvent({
      activityId,
      kind: input.kind,
      payload: input.payload ?? null,
      submissionId: input.submissionId ?? null,
    });

    if (!result.idempotentReplay) {
      this.wakeWaiters(activityId);
    }
    return result;
  }

  /**
   * Wake any active long-poll waiters for `event.activityId`.
   * Intended to be called from `L1ActivityManager`'s `onActivityEvent` hook.
   */
  notifyEvent(event: ActivityEventRecord): void {
    this.wakeWaiters(event.activityId);
  }

  async wait(
    input: ActivityWaitInput,
    signal?: AbortSignal,
  ): Promise<ActivityWaitResult> {
    const activityId =
      typeof input.activityId === "string" ? input.activityId.trim() : "";
    if (activityId.length === 0) {
      throw new ActivityEventLogError(
        "INVALID_INPUT",
        "activityId must be a non-empty string.",
      );
    }

    const afterSeq = input.afterSeq ?? 0;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new ActivityEventLogError(
        "INVALID_INPUT",
        "afterSeq must be a non-negative safe integer.",
      );
    }

    const timeoutMs = input.timeoutMs ?? DEFAULT_ACTIVITY_WAIT_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > MAX_ACTIVITY_WAIT_TIMEOUT_MS
    ) {
      throw new ActivityEventLogError(
        "INVALID_INPUT",
        `timeoutMs must be an integer between 0 and ${MAX_ACTIVITY_WAIT_TIMEOUT_MS}.`,
      );
    }

    const maxBytes = input.maxBytes ?? DEFAULT_ACTIVITY_WAIT_MAX_BYTES;
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      maxBytes > DEFAULT_ACTIVITY_WAIT_MAX_BYTES
    ) {
      throw new ActivityEventLogError(
        "INVALID_INPUT",
        `maxBytes must be an integer between 1 and ${DEFAULT_ACTIVITY_WAIT_MAX_BYTES}.`,
      );
    }

    const activity = this.store.getActivity(activityId);
    if (!activity) {
      throw new ActivityEventLogError(
        "ACTIVITY_NOT_FOUND",
        `Activity "${activityId}" was not found.`,
      );
    }

    const currentTail = this.store.getActivityEventTailSeq(activityId);
    if (afterSeq > currentTail) {
      throw new ActivityEventLogError(
        "INVALID_CURSOR",
        `Cursor afterSeq (${afterSeq}) is ahead of current event tail (${currentTail}).`,
        { afterSeq, currentTail },
      );
    }

    // Follow-up page drain against an already-captured snapshotTail never blocks.
    if (input.snapshotTail !== undefined) {
      if (
        !Number.isSafeInteger(input.snapshotTail) ||
        input.snapshotTail < afterSeq ||
        input.snapshotTail > currentTail
      ) {
        throw new ActivityEventLogError(
          "INVALID_CURSOR",
          `snapshotTail (${String(input.snapshotTail)}) must be between afterSeq (${afterSeq}) and current tail (${currentTail}).`,
          { afterSeq, snapshotTail: input.snapshotTail, currentTail },
        );
      }
      return this.readBoundedPage(
        activityId,
        afterSeq,
        input.snapshotTail,
        maxBytes,
        false,
      );
    }

    // Immediate return if events already exist or activity is already sealed.
    if (
      currentTail > afterSeq ||
      this.store.getActivityTerminalEvent(activityId) !== null
    ) {
      return this.readBoundedPage(
        activityId,
        afterSeq,
        currentTail,
        maxBytes,
        false,
      );
    }

    if (timeoutMs === 0 || this.disposed) {
      return this.readBoundedPage(
        activityId,
        afterSeq,
        currentTail,
        maxBytes,
        true,
      );
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    // Race-free check-then-register-waiter-then-recheck.
    const wokeByEvent = await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        const bucket = this.waiters.get(activityId);
        if (bucket) {
          bucket.delete(onWake);
          if (bucket.size === 0) {
            this.waiters.delete(activityId);
          }
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (eventDriven: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(eventDriven);
      };

      const onWake = (disposed = false): void => {
        finish(!disposed);
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };

      let bucket = this.waiters.get(activityId);
      if (!bucket) {
        bucket = new Set();
        this.waiters.set(activityId, bucket);
      }
      bucket.add(onWake);

      // Recheck after registering the waiter.
      if (this.disposed) {
        finish(false);
        return;
      }
      if (
        this.store.getActivityEventTailSeq(activityId) > afterSeq ||
        this.store.getActivityTerminalEvent(activityId) !== null
      ) {
        finish(true);
        return;
      }

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      timer.unref();
    });

    const newTail = this.store.getActivityEventTailSeq(activityId);
    const hasTerminal =
      this.store.getActivityTerminalEvent(activityId) !== null;
    const timedOut = !wokeByEvent && newTail <= afterSeq && !hasTerminal;
    return this.readBoundedPage(
      activityId,
      afterSeq,
      newTail,
      maxBytes,
      timedOut,
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const [, bucket] of this.waiters) {
      for (const wake of [...bucket]) {
        wake(true);
      }
    }
    this.waiters.clear();
  }

  private wakeWaiters(activityId: string): void {
    const bucket = this.waiters.get(activityId);
    if (!bucket) return;
    for (const wake of [...bucket]) {
      wake();
    }
  }

  private readBoundedPage(
    activityId: string,
    afterSeq: number,
    snapshotTail: number,
    maxBytes: number,
    timedOut: boolean,
  ): ActivityWaitResult {
    const page = this.store.listActivityEventsPage(
      activityId,
      afterSeq,
      snapshotTail,
      maxBytes,
    );
    const lastEvent =
      page.events.length > 0 ? page.events[page.events.length - 1] : null;
    const nextSeq = lastEvent ? lastEvent.seq : afterSeq;
    const hasMore = page.hasMore || nextSeq < snapshotTail;
    const terminalEvent = this.store.getActivityTerminalEvent(activityId);
    const terminated =
      terminalEvent !== null && !hasMore && nextSeq >= terminalEvent.seq;
    return {
      activityId,
      events: page.events,
      nextSeq,
      snapshotTail,
      hasMore,
      timedOut,
      terminated,
      reason: terminated ? terminalEvent.reason : null,
    };
  }
}

function createAbortError(): Error {
  const err = new Error("Activity wait was aborted.");
  err.name = "AbortError";
  return err;
}
