import { CID } from "multiformats/cid";
import { swarmUrl } from "./config.js";
import { syntax } from "./host-error.js";

export interface NormalizedFsPath {
  /** Normalized relative path; empty string for root "/". */
  path: string;
  /** Path segments; empty array for root "/". */
  segments: string[];
  /** True when the normalized path is root "/". */
  isRoot: boolean;
}

export type FsReadTarget =
  | {
      mode: "swarm";
      /** Optional Swarm alias or URL from `ipab://<swarm>/...`. */
      swarm?: string;
      /** Normalized relative path; empty string for root "/". */
      path: string;
      /** True when input used `ipab://` URI syntax. */
      fromUri: boolean;
    }
  | {
      mode: "cid";
      /** Canonical CIDv1 string. */
      rootCid: string;
      /** Normalized relative subpath; empty string for the root CID itself. */
      subpath: string;
    };

export const BINARY_SNIFF_BYTES = 8192;

/**
 * Inspects a byte buffer for binary content (NUL bytes or invalid UTF-8).
 * When `isComplete` is false, trailing incomplete UTF-8 multi-byte sequences
 * at the buffer boundary are tolerated via `{ stream: true }`.
 */
export function isBinaryBuffer(
  bytes: Uint8Array,
  isComplete: boolean,
): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0x00) return true;
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    decoder.decode(bytes, { stream: !isComplete });
    return false;
  } catch {
    return true;
  }
}

/**
 * Detects whether a plain Swarm path looks like `<CID>` or `<CID>/<subpath>`
 * so callers can append a helpful `ipfs://` hint on NOT_FOUND.
 */
export function tryExtractBareCidPath(
  path: string,
): { cid: string; subpath: string } | undefined {
  if (!path) return undefined;
  const slash = path.indexOf("/");
  const first = slash === -1 ? path : path.slice(0, slash);
  const rest = slash === -1 ? "" : path.slice(slash + 1);
  try {
    const cid = CID.parse(first).toV1().toString();
    return { cid, subpath: rest };
  } catch {
    return undefined;
  }
}

function decodeUriComponentSyntax(
  value: string,
  part: "authority" | "path",
): string {
  try {
    return decodeURIComponent(value);
  } catch {
    syntax(`Malformed percent-encoding in IPAB URI ${part}.`);
  }
}

/**
 * Unified read-target parser shared across `fs cat`, `fs ls`, and `fs stat`.
 *
 * Priority:
 * 1. `ipab://<swarm>/<path>` or `ipab:///<path>`
 * 2. `ipfs://<CID>[/<subpath>]`
 * 3. Plain Swarm path (via `normalizeSwarmFsPath`)
 */
export function parseFsReadTarget(
  input: string | undefined,
  options?: {
    allowRoot?: boolean;
    allowTrailingSlash?: boolean;
    allowEmpty?: boolean;
  },
): FsReadTarget {
  const allowRoot = options?.allowRoot ?? false;
  const allowTrailingSlash = options?.allowTrailingSlash ?? false;
  const allowEmpty = options?.allowEmpty ?? allowRoot;

  if (input === undefined || input === "") {
    if (allowEmpty) return { mode: "swarm", path: "", fromUri: false };
    syntax("Path must not be empty.");
  }

  // 1. ipab:// URI
  if (/^ipab:/i.test(input)) {
    if (/^ipab:\/\/https?:\/\//i.test(input)) {
      syntax(
        "Unencoded configuration URL in IPAB URI. Percent-encode the entire configuration URL and each path segment separately.",
      );
    }
    const match = /^ipab:\/\/([^/]*)\/(.*)$/is.exec(input);
    if (!match) {
      syntax(
        "Invalid IPAB URI; expected ipab://<swarm>/<path> or ipab:///<path>.",
      );
    }
    const authority = decodeUriComponentSyntax(match[1]!, "authority");
    if (authority && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(authority)) {
      if (!/^https?:\/\//i.test(authority)) {
        syntax(
          "Invalid IPAB URI authority; use a registered alias or percent-encoded configuration URL.",
        );
      }
      try {
        swarmUrl(authority);
      } catch {
        syntax(
          "Invalid IPAB URI authority; use a registered alias or percent-encoded configuration URL.",
        );
      }
    }
    const rawPath = match[2]!;
    if (/[?#\s]/.test(rawPath)) {
      syntax(
        "Invalid IPAB URI path; queries, fragments, and whitespace are not supported.",
      );
    }
    if (rawPath === "") {
      if (!allowRoot) syntax("Root path is not allowed for this operation.");
      return {
        mode: "swarm",
        ...(authority ? { swarm: authority } : {}),
        path: "",
        fromUri: true,
      };
    }
    const trailingSlash = rawPath.endsWith("/");
    const body = trailingSlash ? rawPath.slice(0, -1) : rawPath;
    if (trailingSlash && !allowTrailingSlash) {
      syntax(`Trailing slash is not allowed in path "${input}".`);
    }
    if (body === "") {
      syntax(`Path "${input}" must not contain consecutive slashes.`);
    }
    const decodedSegments = body.split("/").map((segment) => {
      const decoded = decodeUriComponentSyntax(segment, "path");
      if (/[/\\]/.test(decoded)) {
        syntax(
          "Invalid IPAB URI path separator; use literal / between segments, never an encoded slash or backslash.",
        );
      }
      return decoded;
    });
    const normalized = normalizeSwarmFsPath(decodedSegments.join("/"), {
      allowRoot,
      allowTrailingSlash: false,
    });
    return {
      mode: "swarm",
      ...(authority ? { swarm: authority } : {}),
      path: normalized.path,
      fromUri: true,
    };
  }

  // 2. ipfs:// URI
  if (/^ipfs:/i.test(input)) {
    if (!/^ipfs:\/\//i.test(input)) {
      syntax("Invalid IPFS URI; expected ipfs://<CID>[/<subpath>].");
    }
    const rest = input.slice("ipfs://".length);
    if (!rest || /[?#]/.test(rest)) {
      syntax("Invalid IPFS URI; expected ipfs://<CID>[/<subpath>].");
    }
    const slash = rest.indexOf("/");
    const cidPart = slash === -1 ? rest : rest.slice(0, slash);
    const subpathPart = slash === -1 ? undefined : rest.slice(slash + 1);
    if (!cidPart) {
      syntax("Invalid IPFS URI; expected ipfs://<CID>[/<subpath>].");
    }
    let rootCid: string;
    try {
      rootCid = CID.parse(cidPart).toV1().toString();
    } catch {
      syntax("Invalid IPFS URI; expected ipfs://<CID>[/<subpath>].");
    }
    let subpath = "";
    if (subpathPart !== undefined) {
      if (subpathPart === "") {
        if (!allowTrailingSlash) {
          syntax(`Trailing slash is not allowed in URI "${input}".`);
        }
      } else if (subpathPart.startsWith("/")) {
        syntax(`URI "${input}" must not contain consecutive slashes.`);
      } else {
        const normalized = normalizeSwarmFsPath(subpathPart, {
          allowRoot: true,
          allowTrailingSlash,
        });
        subpath = normalized.path;
      }
    }
    return {
      mode: "cid",
      rootCid,
      subpath,
    };
  }

  // 3. Plain Swarm path
  const normalized = normalizeSwarmFsPath(input, {
    allowRoot,
    allowTrailingSlash,
  });
  return {
    mode: "swarm",
    path: normalized.path,
    fromUri: false,
  };
}

// eslint-disable-next-line no-control-regex
const FORBIDDEN_PATH_CHARS = /[\\:%*?"<>|\u0000-\u001f\u007f]/;

/**
 * Normalizes a Swarm UnixFS path and rejects unsafe or invalid syntax with
 * exitCode 2 / INVALID_ARGUMENT.
 */
export function normalizeSwarmFsPath(
  input: string | undefined,
  options?: { allowRoot?: boolean; allowTrailingSlash?: boolean },
): NormalizedFsPath {
  const allowRoot = options?.allowRoot ?? false;
  const allowTrailingSlash = options?.allowTrailingSlash ?? false;

  if (input === undefined || input === "") {
    if (allowRoot) return { path: "", segments: [], isRoot: true };
    syntax("Path must not be empty.");
  }

  if (input.length > 1024)
    syntax("Path exceeds maximum length of 1024 characters.");

  if (FORBIDDEN_PATH_CHARS.test(input))
    syntax(`Path "${input}" contains forbidden characters.`);

  if (input.includes("//"))
    syntax(`Path "${input}" must not contain consecutive slashes.`);

  if (input === "/" || input === ".") {
    if (allowRoot) return { path: "", segments: [], isRoot: true };
    syntax("Root path is not allowed for this operation.");
  }

  let normalized = input.startsWith("/") ? input.slice(1) : input;

  if (normalized.endsWith("/")) {
    if (!allowTrailingSlash)
      syntax(`Trailing slash is not allowed in path "${input}".`);
    normalized = normalized.slice(0, -1);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..")
      syntax(`Path "${input}" contains an invalid segment "${segment}".`);
    if (segment.endsWith(".") || segment.endsWith(" "))
      syntax(
        `Path "${input}" segment "${segment}" must not end with a dot or space.`,
      );
  }

  return {
    path: segments.join("/"),
    segments,
    isRoot: false,
  };
}
