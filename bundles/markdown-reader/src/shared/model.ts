import { CID } from "multiformats/cid";

export type ReaderTarget = {
  reference: string;
  path: string;
  fragment: string;
  swarm?: string;
};
export type ReaderPage = {
  reference: string;
  cid: string;
  targetCid: string;
  swarm: string;
  title: string;
  description: string;
  entry: string;
  path: string;
  contentType: string;
  schemaCid: string;
  files: string[];
  text: string;
};
export type LoadPage = (
  target: ReaderTarget,
  signal: AbortSignal,
) => Promise<ReaderPage>;

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}
export function string(value: unknown, maximum = 2048): string {
  if (typeof value !== "string" || value.length > maximum)
    throw new Error("Invalid or oversized text");
  return value;
}
export function parseTarget(value: unknown): ReaderTarget {
  const data = record(value);
  const reference = string(data.reference);
  if (!reference) throw new Error("A Bundle reference is required");
  return {
    reference,
    path: string(data.path),
    fragment: string(data.fragment),
    ...(data.swarm ? { swarm: string(data.swarm) } : {}),
  };
}
export function parsePage(value: unknown): ReaderPage {
  const data = record(value);
  if (
    !Array.isArray(data.files) ||
    data.files.length > 2048 ||
    !data.files.every((item): item is string => typeof item === "string")
  )
    throw new Error("Invalid Bundle file list");
  return {
    reference: string(data.reference),
    cid: string(data.cid),
    targetCid: string(data.targetCid),
    swarm: string(data.swarm),
    title: string(data.title, 1024 * 1024),
    description: string(data.description, 1024 * 1024),
    entry: string(data.entry),
    path: string(data.path),
    contentType: string(data.contentType),
    schemaCid: string(data.schemaCid),
    files: data.files,
    text: string(data.text, 512 * 1024),
  };
}
export function markdownFile(path: string): boolean {
  return /\.(?:md|markdown)$/i.test(path);
}
export function bundlePath(path: string): string {
  if (
    /[\\?#]/u.test(path) ||
    [...path].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw new Error("Unsafe Bundle path");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw new Error("Link escapes the Bundle");
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}
function decodedPath(path: string): string {
  return path
    .split("/")
    .map((part) => {
      const decoded = decodeURIComponent(part);
      if (decoded.includes("/") || decoded.includes("\\"))
        throw new Error("Encoded path separators are unsupported");
      return decoded;
    })
    .join("/");
}
export function targetFromReference(value: string, swarm = ""): ReaderTarget {
  const input = value.trim();
  const hash = input.indexOf("#");
  const reference = hash < 0 ? input : input.slice(0, hash);
  const fragment = hash < 0 ? "" : decodeURIComponent(input.slice(hash + 1));
  if (/^ipfs:/i.test(reference)) {
    const match = /^ipfs:\/\/([^/?]+)(?:\/([^?]*))?$/iu.exec(reference);
    if (!match) throw new Error("Expected ipfs://CID/Bundle-path");
    return {
      reference: CID.parse(match[1]!).toV1().toString(),
      path: bundlePath(decodedPath(match[2] ?? "")),
      fragment,
      ...(swarm ? { swarm } : {}),
    };
  }
  if (/^ipab:/i.test(reference)) {
    if (!/^ipab:\/\/[^/]*\/[^?#\s]+$/iu.test(reference))
      throw new Error("Expected ipab://SWARM/NAME");
    return {
      reference: reference.replace(
        /^ipab:\/\/\//iu,
        swarm ? `ipab://${encodeURIComponent(swarm)}/` : "ipab:///",
      ),
      path: "",
      fragment,
    };
  }
  if (!reference || /[:/\\?\s]/u.test(reference))
    throw new Error(
      "Expected a CID, packaged builtin, Swarm IPAB or IPFS reference",
    );
  return { reference, path: "", fragment, ...(swarm ? { swarm } : {}) };
}
export function followLink(href: string, page: ReaderPage): ReaderTarget {
  if (href.startsWith("#"))
    return {
      reference: page.cid,
      path: page.path,
      fragment: decodeURIComponent(href.slice(1)),
      ...(page.swarm ? { swarm: page.swarm } : {}),
    };
  if (/^(?:ipab|ipfs):/i.test(href))
    return targetFromReference(href, page.swarm);
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//"))
    throw new Error(
      "Only IPAB, IPFS and Bundle-relative links can be followed",
    );
  const hash = href.indexOf("#");
  const path = decodedPath(hash < 0 ? href : href.slice(0, hash));
  const base = href.startsWith("/")
    ? ""
    : page.path.slice(0, page.path.lastIndexOf("/") + 1);
  return {
    reference: page.cid,
    path: path ? bundlePath(base + path) : page.path,
    fragment: hash < 0 ? "" : decodeURIComponent(href.slice(hash + 1)),
    ...(page.swarm ? { swarm: page.swarm } : {}),
  };
}
export function headingId(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/gu, "-");
}
