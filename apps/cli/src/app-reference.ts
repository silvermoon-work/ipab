import { isAbsolute } from "node:path";
import { CID } from "multiformats/cid";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import { HostError, syntax } from "@ipab/host-client";
import { parseNameReference } from "./name-reference.js";

const APP_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

function tryParseCidV1(raw: string): CID | null {
  try {
    const parsed = CID.parse(raw);
    return parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function validateAppName(raw: string): string {
  if (
    typeof raw !== "string" ||
    !APP_NAME_PATTERN.test(raw) ||
    raw.includes("..") ||
    tryParseCidV1(raw) !== null
  ) {
    throw new HostError(
      `Invalid App name "${raw}". Use 1..64 lowercase ASCII letters, digits, ".", "_", or "-" starting and ending with an alphanumeric character (not a CID or URI).`,
      2,
      "VALIDATION_ERROR",
      "validation",
    );
  }
  return raw;
}

export type ClassifiedAppReference =
  | { readonly kind: "builtin"; readonly raw: string }
  | {
      readonly kind: "ipab-uri";
      readonly raw: string;
      readonly swarm?: string;
      readonly name: string;
    }
  | {
      readonly kind: "ipfs-cid";
      readonly raw: string;
      readonly cid: string;
    }
  | {
      readonly kind: "cid";
      readonly raw: string;
      readonly cid: string;
    }
  | {
      readonly kind: "explicit-local-path";
      readonly raw: string;
    }
  | {
      readonly kind: "bare-app-name";
      readonly raw: string;
      readonly name: string;
    }
  | {
      readonly kind: "invalid";
      readonly raw: string;
      readonly reason: string;
    };

export function isExplicitLocalAppPath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    isAbsolute(value) ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("//") ||
    value.startsWith("\\\\") ||
    value.includes("/") ||
    value.includes("\\") ||
    /\.car$/i.test(value)
  );
}

/**
 * Shared 7-tier lexical classifier for App references:
 * 1. builtin: URI (rejected as non-App via rejectBuiltinAppReference)
 * 2. ipab:// URI (or legacy name: syntax error)
 * 3. ipfs://<CID> (exact CID without subpath, normalized to CIDv1)
 * 4. exact CID (normalized to CIDv1)
 * 5. explicit local path (., .., ./, ../, .\, ..\, absolute, drive, UNC, / or \, *.car)
 * 6. bare App name (passes validateAppName; *.car already excluded by tier 5)
 * 7. invalid
 */
export function classifyAppReference(raw: string): ClassifiedAppReference {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      kind: "invalid",
      raw: trimmed,
      reason: "App reference cannot be empty.",
    };
  }

  // Tier 1: builtin:
  if (isBuiltinReference(trimmed)) {
    return { kind: "builtin", raw: trimmed };
  }

  // Tier 2: name: (syntax error) or ipab:// URI
  if (/^name:/i.test(trimmed) || /^ipab:/i.test(trimmed)) {
    const parsed = parseNameReference(trimmed);
    if (parsed) {
      return {
        kind: "ipab-uri",
        raw: trimmed,
        ...(parsed.swarm !== undefined ? { swarm: parsed.swarm } : {}),
        name: parsed.name,
      };
    }
  }

  // Tier 3: ipfs://<CID> (no subpath)
  if (/^ipfs:\/\//i.test(trimmed)) {
    const rest = trimmed.slice("ipfs://".length);
    if (
      !rest ||
      rest.includes("/") ||
      rest.includes("\\") ||
      rest.includes("?") ||
      rest.includes("#")
    ) {
      syntax(
        `Invalid IPFS App URI "${trimmed}"; expected ipfs://<CID> without a subpath.`,
      );
    }
    try {
      const cid = CID.parse(rest).toV1().toString();
      return { kind: "ipfs-cid", raw: trimmed, cid };
    } catch {
      syntax(
        `Invalid IPFS App URI "${trimmed}"; expected a valid CID after ipfs://.`,
      );
    }
  }

  // Tier 4: exact CID
  try {
    const cid = CID.parse(trimmed).toV1().toString();
    return { kind: "cid", raw: trimmed, cid };
  } catch {
    /* Not a CID. */
  }

  // Tier 5: explicit local path (including *.car)
  if (isExplicitLocalAppPath(trimmed)) {
    return { kind: "explicit-local-path", raw: trimmed };
  }

  // Tier 6: bare App name
  try {
    const name = validateAppName(trimmed);
    return { kind: "bare-app-name", raw: trimmed, name };
  } catch {
    /* Not a valid bare App name. */
  }

  // Tier 7: invalid
  return {
    kind: "invalid",
    raw: trimmed,
    reason: `Invalid App reference "${trimmed}".`,
  };
}

export function rejectBuiltinAppReference(raw: string): never {
  const parsed = parseBuiltinUri(raw);
  throw new HostError(
    `Invalid App reference "${raw}": "${parsed?.uri ?? raw}" is a built-in Schema URI, not an App. Use a bare App name in ipab/apps/<name> (e.g. console), an ipab:// URI, a CID, or a local path instead.`,
    2,
    "INVALID_BUILTIN_URI",
  );
}

export function invalidAppReferenceError(raw: string): HostError {
  return new HostError(
    `Invalid App reference "${raw}". Use a valid App name (ipab/apps/<name>), an ipab:// URI, an ipfs://<CID> URI, a CID, or an explicit local path (e.g. ./<path>).`,
    2,
    "VALIDATION_ERROR",
    "validation",
  );
}
