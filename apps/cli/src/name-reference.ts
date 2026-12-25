import { isBuiltinReference } from "./builtin-uri.js";
import { syntax } from "@ipab/host-client";
import { relativePath } from "./path-tools.js";

export function formalName(name: string): string {
  relativePath(name);
  if (isBuiltinReference(name)) syntax("Invalid formal Name.");
  return name;
}

export function templateName(name: string): string {
  if (name.includes(":"))
    syntax("Template NAME must be a safe relative Name, not a URI.");
  return formalName(name);
}
