import { isAbsolute } from "node:path";
import { CID } from "multiformats/cid";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import { HostError, syntax } from "@ipab/host-client";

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

export function classifyAppReference(raw: string): ClassifiedAppReference {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      kind: "invalid",
      raw: trimmed,
      reason: "App reference cannot be empty.",
    };
  }

  if (isBuiltinReference(trimmed)) {
    return { kind: "builtin", raw: trimmed };
  }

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

  try {
    const cid = CID.parse(trimmed).toV1().toString();
    return { kind: "cid", raw: trimmed, cid };
  } catch {
    /* Not a CID. */
  }

  if (
    !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    isExplicitLocalAppPath(trimmed)
  ) {
    return { kind: "explicit-local-path", raw: trimmed };
  }

  try {
    const name = validateAppName(trimmed);
    return { kind: "bare-app-name", raw: trimmed, name };
  } catch {
    /* Not a valid bare App name. */
  }

  return {
    kind: "invalid",
    raw: trimmed,
    reason: `Invalid App reference "${trimmed}".`,
  };
}

export function rejectBuiltinAppReference(raw: string): never {
  const parsed = parseBuiltinUri(raw);
  throw new HostError(
    `Invalid App reference "${raw}": "${parsed?.uri ?? raw}" is a built-in Schema URI, not an App. Use an App Bundle CID instead.`,
    2,
    "INVALID_BUILTIN_URI",
  );
}

export function invalidAppReferenceError(raw: string): HostError {
  return new HostError(
    `Invalid App reference "${raw}". Use a registered App name, an ipfs://<CID> URI, a CID, or an explicit local path (e.g. ./<path>).`,
    2,
    "VALIDATION_ERROR",
    "validation",
  );
}
