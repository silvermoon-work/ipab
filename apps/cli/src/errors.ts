export { HostError, object, syntax } from "./host-error.js";

export function message(error: unknown): string {
  let text =
    error instanceof Error ? error.message : "Unknown operation failure.";
  if (error instanceof ContentBundleError)
    text += `${error.path ? ` [${error.path}]` : ""}${error.pointer ? ` at ${error.pointer}` : ""}`;
  return text.replace(/https?:\/\/[^\s"']+/g, (value) => {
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

import { ContentBundleError } from "@ipab/bundle";
