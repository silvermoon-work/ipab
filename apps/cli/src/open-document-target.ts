import { isAbsolute } from "node:path";
import { CID } from "multiformats/cid";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import { syntax } from "./host-error.js";
import { formatNameReference } from "./name-reference.js";
import { exactCid } from "./state.js";
import { normalizeSwarmFsPath, parseFsReadTarget } from "./swarm-fs-path.js";

export type ClassifiedOpenDocumentTarget =
  | {
      readonly kind: "swarm-uri";
      readonly raw: string;
      readonly swarm?: string;
      readonly path: string;
    }
  | {
      readonly kind: "swarm-relative";
      readonly raw: string;
      readonly path: string;
    }
  | {
      readonly kind: "cid";
      readonly raw: string;
      readonly cid: string;
      readonly fromIpfsUri: boolean;
    }
  | {
      readonly kind: "builtin";
      readonly raw: string;
      readonly uri: string;
    }
  | {
      readonly kind: "explicit-local-path";
      readonly raw: string;
    }
  | {
      readonly kind: "ambiguous-root-path";
      readonly raw: string;
    }
  | {
      readonly kind: "relative-local-path";
      readonly raw: string;
    };

export function isExplicitLocalDocumentPath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    /\.car$/i.test(value) ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("\\\\") ||
    value.startsWith("//") ||
    value.startsWith("\\") ||
    (isAbsolute(value) && !(value.startsWith("/") && !value.startsWith("//")))
  );
}

/**
 * Classifies and normalizes an `open` document target without performing
 * filesystem I/O.
 *
 * Precedence:
 * 1. `name:` (rejected) and `ipab:` URIs (single trailing slash normalized)
 * 2. `builtin:` URIs (validated; non-schema URIs rejected with INVALID_BUILTIN_URI)
 * 3. `ipfs:` URIs (case-insensitive; Bundle root `ipfs://<CID>` only, normalized to CIDv1)
 * 4. Exact bare CID (normalized to CIDv1)
 * 5. Explicit local paths (`.`, `..`, dot-relative, drive/UNC, absolute, `.car`)
 * 6. Single-leading-`/` paths (caller disambiguates existing local vs explicit-Swarm missing)
 * 7. Ordinary relative paths:
 *    - with `swarmExplicit: true` -> validated Swarm path before any cwd probe
 *    - otherwise -> caller-cwd relative local path
 */
export function classifyOpenDocumentTarget(
  input: string,
  options?: { readonly swarmExplicit?: boolean },
): ClassifiedOpenDocumentTarget {
  if (input.length === 0) {
    syntax("Open target must not be empty.");
  }

  // 1. Legacy name: (rejected) and ipab: URIs
  if (/^name:/i.test(input)) {
    syntax("name: is unsupported; use ipab://ALIAS/PATH.");
  }
  if (/^ipab:/i.test(input)) {
    const parsed = parseFsReadTarget(input, {
      allowRoot: true,
      allowTrailingSlash: true,
      allowEmpty: false,
    });
    if (parsed.mode !== "swarm") {
      syntax("Invalid IPAB URI.");
    }
    return {
      kind: "swarm-uri",
      raw: input,
      ...(parsed.swarm !== undefined ? { swarm: parsed.swarm } : {}),
      path: parsed.path,
    };
  }

  // 2. builtin: URIs
  if (isBuiltinReference(input)) {
    const parsed = parseBuiltinUri(input)!;
    return {
      kind: "builtin",
      raw: input,
      uri: parsed.uri,
    };
  }

  // 3. ipfs: URIs (case-insensitive; Bundle root ipfs://<CID> only, no subpath)
  if (/^ipfs:/i.test(input)) {
    const parsed = parseFsReadTarget(input, {
      allowRoot: false,
      allowTrailingSlash: false,
      allowEmpty: false,
    });
    if (parsed.mode !== "cid" || parsed.subpath !== "") {
      syntax(
        `Invalid IPFS Open target "${input}"; expected ipfs://<CID> without a subpath.`,
      );
    }
    return {
      kind: "cid",
      raw: input,
      cid: exactCid(parsed.rootCid),
      fromIpfsUri: true,
    };
  }

  // 4. Bare CID
  try {
    CID.parse(input);
    return {
      kind: "cid",
      raw: input,
      cid: exactCid(input),
      fromIpfsUri: false,
    };
  } catch {
    /* Not a bare CID. */
  }

  // 5. Explicit local path
  if (isExplicitLocalDocumentPath(input)) {
    return {
      kind: "explicit-local-path",
      raw: input,
    };
  }

  // 6. Single-leading-slash path (disambiguated by caller against local fs)
  if (input.startsWith("/") && !input.startsWith("//")) {
    return {
      kind: "ambiguous-root-path",
      raw: input,
    };
  }

  // 7. Relative path
  if (options?.swarmExplicit) {
    const normalized = normalizeSwarmFsPath(input, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    return {
      kind: "swarm-relative",
      raw: input,
      path: normalized.path,
    };
  }

  return {
    kind: "relative-local-path",
    raw: input,
  };
}

export function formatSwarmOpenUri(swarmLabel: string, path: string): string {
  return formatNameReference(swarmLabel, path);
}
