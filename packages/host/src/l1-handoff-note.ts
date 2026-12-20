import { L1StoreError, type L1Store, type NoteRecord } from "./l1-store.js";

export type HandoffNoteErrorCode =
  | "note_conflict"
  | "idempotency_conflict"
  | "activity_not_found"
  | "invalid_input";

export interface HandoffNoteConflictDetails {
  readonly currentVersion: number;
  readonly currentText: string | null;
}

export class HandoffNoteError extends Error {
  readonly code: HandoffNoteErrorCode;
  readonly details: HandoffNoteConflictDetails | undefined;

  constructor(
    code: HandoffNoteErrorCode,
    message: string,
    details?: HandoffNoteConflictDetails,
  ) {
    super(message);
    this.name = "HandoffNoteError";
    this.code = code;
    this.details = details;
  }
}

export interface HandoffNoteCurrent {
  readonly activityId: string;
  readonly version: number;
  readonly text: string | null;
  readonly author: string | null;
  readonly operationId: string | null;
  readonly updatedAt: string | null;
}

export interface HandoffNoteHistoryEntry {
  readonly activityId: string;
  readonly version: number;
  readonly text: string | null;
  readonly author: string;
  readonly operationId: string;
  readonly createdAt: string;
}

export interface HandoffNoteSetResult {
  readonly note: HandoffNoteCurrent;
  readonly idempotentReplay: boolean;
}

function toCurrentNote(record: NoteRecord): HandoffNoteCurrent {
  return {
    activityId: record.activityId,
    version: record.version,
    text: record.content,
    author: record.author,
    operationId: record.operationId,
    updatedAt: record.timestamp,
  };
}

/**
 * Versioned CAS + append-only Handoff Note service backed by L1 SQLite store.
 * - Independent of App process online state (works while running, stopped, or absent).
 * - Single-transaction `operationId` idempotency + `expectedVersion` optimistic CAS.
 * - Clearing a note appends a `null` entry and increments `version`.
 */
export class L1HandoffNoteService {
  private readonly store: L1Store;

  constructor(store: L1Store) {
    this.store = store;
  }

  get(activityId: string): HandoffNoteCurrent {
    const id = activityId.trim();
    if (!id) {
      throw new HandoffNoteError(
        "invalid_input",
        "activityId must be nonempty.",
      );
    }
    const activity = this.store.getActivity(id);
    if (!activity) {
      throw new HandoffNoteError(
        "activity_not_found",
        `Activity "${id}" not found.`,
      );
    }
    const current = this.store.getCurrentNote(id);
    if (!current) {
      return {
        activityId: id,
        version: 0,
        text: null,
        author: null,
        operationId: null,
        updatedAt: null,
      };
    }
    return toCurrentNote(current);
  }

  set(
    activityId: string,
    expectedVersion: number,
    text: string | null,
    operationId: string,
    author = "user",
  ): HandoffNoteSetResult {
    const id = activityId.trim();
    const opId = operationId.trim();
    const resolvedAuthor = author.trim() || "user";

    if (!id) {
      throw new HandoffNoteError(
        "invalid_input",
        "activityId must be nonempty.",
      );
    }
    if (!opId) {
      throw new HandoffNoteError(
        "invalid_input",
        "operationId must be nonempty.",
      );
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw new HandoffNoteError(
        "invalid_input",
        `expectedVersion must be a non-negative integer, got ${String(expectedVersion)}.`,
      );
    }

    return this.store.transaction(() => {
      try {
        const res = this.store.appendNote({
          activityId: id,
          expectedVersion,
          content: text,
          author: resolvedAuthor,
          operationId: opId,
        });
        return {
          note: toCurrentNote(res.note),
          idempotentReplay: res.idempotentReplay,
        };
      } catch (err) {
        if (err instanceof L1StoreError) {
          if (err.code === "NOT_FOUND") {
            throw new HandoffNoteError(
              "activity_not_found",
              `Activity "${id}" not found.`,
            );
          }
          if (err.code === "IDEMPOTENCY_CONFLICT") {
            throw new HandoffNoteError("idempotency_conflict", err.message);
          }
          if (err.code === "VERSION_CONFLICT") {
            const current = this.store.getCurrentNote(id);
            const currentVersion = current ? current.version : 0;
            const currentText = current ? current.content : null;
            throw new HandoffNoteError(
              "note_conflict",
              `Handoff note version conflict for activity "${id}": expected ${String(expectedVersion)}, current ${String(currentVersion)}.`,
              { currentVersion, currentText },
            );
          }
        }
        throw err;
      }
    });
  }

  history(activityId: string): HandoffNoteHistoryEntry[] {
    const id = activityId.trim();
    if (!id) {
      throw new HandoffNoteError(
        "invalid_input",
        "activityId must be nonempty.",
      );
    }
    const activity = this.store.getActivity(id);
    if (!activity) {
      throw new HandoffNoteError(
        "activity_not_found",
        `Activity "${id}" not found.`,
      );
    }
    return this.store.listNoteHistory(id).map((record) => ({
      activityId: record.activityId,
      version: record.version,
      text: record.content,
      author: record.author,
      operationId: record.operationId,
      createdAt: record.timestamp,
    }));
  }
}
