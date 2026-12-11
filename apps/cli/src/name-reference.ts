import { isBuiltinReference } from "./builtin-uri.js";
import { swarmUrl } from "./config.js";
import { HostError } from "./host-error.js";
import { relativePath } from "./space-path.js";

export function formalName(name: string): string {
  relativePath(name);
  if (name.length > 256 || isBuiltinReference(name))
    throw new HostError("Invalid formal Name.");
  return name;
}

function decodeNameComponent(
  value: string,
  part: "authority" | "path",
): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HostError(
      `Malformed percent-encoding in IPAB URI ${part}; use valid UTF-8 escapes or copy the reference from ipab search.`,
    );
  }
}

export function parseNameReference(
  reference: string,
): { swarm?: string; name: string } | undefined {
  if (/^name:/i.test(reference))
    throw new HostError("name: is unsupported; use ipab://ALIAS/PATH.");
  if (!/^ipab:/i.test(reference)) return undefined;
  if (/^ipab:\/\/https?:\/\//i.test(reference))
    throw new HostError(
      "Unencoded configuration URL in IPAB URI. Percent-encode the entire configuration URL and each Name path segment separately, or copy the reference from ipab search.",
    );
  const match = /^ipab:\/\/([^/]*)\/(.*)$/is.exec(reference);
  if (!match)
    throw new HostError(
      "Invalid IPAB URI; percent-encode the configuration URL authority and each path segment.",
    );
  const authority = decodeNameComponent(match[1]!, "authority");
  if (authority && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(authority)) {
    if (!/^https?:\/\//i.test(authority))
      throw new HostError(
        "Invalid IPAB URI authority; use a registered alias or the percent-encoded configuration URL.",
      );
    swarmUrl(authority);
  }
  if (/[?#\s]/.test(match[2]!))
    throw new HostError(
      "Invalid IPAB URI path; percent-encode each Name path segment. Queries and fragments are not supported.",
    );
  const segments = match[2]!.split("/").map((segment) => {
    const decoded = decodeNameComponent(segment, "path");
    if (/[/\\]/.test(decoded))
      throw new HostError(
        "Invalid IPAB URI path separator; use literal / between Name segments, never an encoded slash or backslash.",
      );
    return decoded;
  });
  try {
    return {
      ...(authority ? { swarm: authority } : {}),
      name: match[2] === "" ? "" : formalName(segments.join("/")),
    };
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    throw new HostError(
      "Invalid IPAB URI path; use a safe relative Name of at most 256 characters without empty, . or .. segments.",
      error.exitCode,
      error.code,
      error.phase,
    );
  }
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
    throw new HostError(
      "Template NAME must be a safe relative Name, not a URI.",
    );
  return formalName(name);
}
