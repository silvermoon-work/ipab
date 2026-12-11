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

export function syntax(message: string): never {
  throw new HostError(
    `${message} Run ipab --help.`,
    2,
    "INVALID_ARGUMENT",
    "arguments",
  );
}

export function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HostError(`Invalid ${label}.`);
  return value as Record<string, unknown>;
}
