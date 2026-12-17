import { isBuiltinReference } from "./builtin-uri.js";
import { syntax } from "./host-error.js";
import { relativePath } from "./space-path.js";
import { parseFsReadTarget } from "./swarm-fs-path.js";

export function formalName(name: string): string {
  relativePath(name);
  if (isBuiltinReference(name)) syntax("Invalid formal Name.");
  return name;
}

export function parseNameReference(
  reference: string,
): { swarm?: string; name: string } | undefined {
  if (/^name:/i.test(reference))
    syntax("name: is unsupported; use ipab://ALIAS/PATH.");
  if (!/^ipab:/i.test(reference)) return undefined;
  const parsed = parseFsReadTarget(reference, {
    allowRoot: true,
    allowTrailingSlash: false,
    allowEmpty: false,
  });
  if (parsed.mode !== "swarm") syntax("Invalid IPAB URI.");
  return {
    ...(parsed.swarm !== undefined ? { swarm: parsed.swarm } : {}),
    name: parsed.path,
  };
}

export function formatNameReference(swarm: string, name: string): string {
  const segment = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  return `ipab://${segment(swarm)}/${name.split("/").map(segment).join("/")}`;
}

export function templateName(name: string): string {
  if (name.includes(":"))
    syntax("Template NAME must be a safe relative Name, not a URI.");
  return formalName(name);
}
