import { isBuiltinReference } from "./builtin-uri.js";
import { syntax } from "@ipab/host-client";
import { relativePath } from "./path-tools.js";

export function formalName(name: string): string {
  relativePath(name);
  if (isBuiltinReference(name)) syntax("Invalid formal Name.");
  return name;
}

export function parseNameReference(
  reference: string,
): { swarm?: string; name: string } | undefined {
  if (/^name:/i.test(reference))
    syntax("name: is unsupported; use a tree path (/path) or ipfs://<cid>.");
  if (!/^ipab:/i.test(reference)) return undefined;
  const match = /^ipab:\/\/([^/]+)\/?(.*)$/i.exec(reference);
  if (!match) syntax("Invalid IPAB URI.");
  const swarm = decodeURIComponent(match[1]!);
  const rawPath = match[2] ?? "";
  const name = rawPath
    ? rawPath
        .split("/")
        .map((seg) => decodeURIComponent(seg))
        .join("/")
    : "";
  return { swarm, name };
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
