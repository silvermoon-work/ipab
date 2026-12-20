export {
  HostError,
  object,
  pathConflictError,
  syntax,
  type PathConflictDetailEntry,
} from "./host-error.js";

function isContentBundleError(
  error: unknown,
): error is Error & { path?: unknown; pointer?: unknown } {
  return error instanceof Error && error.name === "ContentBundleError";
}

export function message(error: unknown): string {
  let text =
    error instanceof Error ? error.message : "Unknown operation failure.";
  if (isContentBundleError(error)) {
    const errorPath = typeof error.path === "string" ? error.path : "";
    const errorPointer = typeof error.pointer === "string" ? error.pointer : "";
    text += `${errorPath ? ` [${errorPath}]` : ""}${errorPointer ? ` at ${errorPointer}` : ""}`;
  }
  return text.replace(/https?:\/\/[^\s"']+/gi, (value) => {
    try {
      const url = new URL(value);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      return "[redacted URL]";
    }
  });
}
