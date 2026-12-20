import { HostError } from "./host-error.js";

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function validateSearchQuery(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    hasControlChars(value)
  ) {
    throw new HostError(
      "Search query must be 1..256 characters without controls.",
      2,
      "INVALID_ARGUMENT",
      "arguments",
    );
  }
  return value;
}
