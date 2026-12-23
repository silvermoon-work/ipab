export class HostError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly code = "OPERATION_FAILED",
    readonly phase = "state",
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HostError";
  }
}

export type RemoteErrorOutcome = "failed" | "unknown";

export class RemoteError extends HostError {
  readonly outcome: RemoteErrorOutcome;

  constructor(
    message: string,
    code = "REMOTE_UNAVAILABLE",
    options?: {
      readonly exitCode?: number;
      readonly outcome?: RemoteErrorOutcome;
      readonly details?: Record<string, unknown>;
    },
  ) {
    super(message, options?.exitCode ?? 1, code, "remote", options?.details);
    this.name = "RemoteError";
    this.outcome = options?.outcome ?? "failed";
  }
}

export interface PathConflictDetailEntry {
  readonly path: string;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly baseCid: string | null;
  readonly oursCid: string | null;
  readonly theirsCid: string | null;
}

export function pathConflictError(
  message: string,
  conflict: {
    readonly path: string;
    readonly expectedCid: string | null;
    readonly actualCid: string | null;
    readonly oursCid?: string | null;
    readonly headCid?: string;
    readonly seq?: number;
    readonly conflicts?: readonly PathConflictDetailEntry[];
  },
): HostError {
  const baseCid = conflict.expectedCid;
  const oursCid = conflict.oursCid ?? null;
  const theirsCid = conflict.actualCid;
  const entry: PathConflictDetailEntry = {
    path: conflict.path,
    expectedCid: conflict.expectedCid,
    actualCid: conflict.actualCid,
    baseCid,
    oursCid,
    theirsCid,
  };
  const conflicts =
    conflict.conflicts && conflict.conflicts.length > 0
      ? [...conflict.conflicts]
      : [entry];
  return new HostError(message, 3, "PATH_CONFLICT", "publication", {
    path: conflict.path,
    expectedCid: conflict.expectedCid,
    actualCid: conflict.actualCid,
    baseCid,
    oursCid,
    theirsCid,
    ...(conflict.headCid !== undefined ? { headCid: conflict.headCid } : {}),
    ...(conflict.seq !== undefined ? { seq: conflict.seq } : {}),
    conflicts,
  });
}

export function syntax(message: string): never {
  const fullMessage = /Run 'ipab(?: [^']+)? --help' for details\.$/u.test(
    message,
  )
    ? message
    : `${message} Run ipab --help.`;
  throw new HostError(fullMessage, 2, "INVALID_ARGUMENT", "arguments");
}

export function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HostError(`Invalid ${label}.`);
  return value as Record<string, unknown>;
}
