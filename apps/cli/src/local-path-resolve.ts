import { lstat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { CID } from "multiformats/cid";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "./app-reference.js";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import { HostError, syntax } from "@ipab/host-client";

function rejectUnsupportedUri(input: string): void {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    syntax(
      `Unsupported URI scheme in "${input}". Use a CID, ipfs://, or a path.`,
    );
  }
}

export interface PreparedCliAppReference {
  readonly app: string;
  readonly appLocalFallbackPath?: string;
}

export async function prepareCliAppReference(
  input: string,
  options: { readonly verifyExplicitPathExists?: boolean } = {},
): Promise<PreparedCliAppReference> {
  const classified = classifyAppReference(input);
  switch (classified.kind) {
    case "builtin":
      return rejectBuiltinAppReference(classified.raw);
    case "ipfs-cid":
    case "cid":
      return { app: classified.raw };
    case "explicit-local-path": {
      const candidate = resolve(classified.raw);
      if (options.verifyExplicitPathExists) {
        try {
          await lstat(candidate);
        } catch {
          throw new HostError(
            `Local path does not exist: ${candidate}.`,
            1,
            "ENOENT",
          );
        }
      }
      return { app: candidate };
    }
    case "bare-app-name": {
      const candidate = resolve(classified.name);
      try {
        const stat = await lstat(candidate);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          return { app: classified.name, appLocalFallbackPath: candidate };
        }
      } catch {
        /* No local fallback directory. */
      }
      return { app: classified.name };
    }
    case "invalid":
      throw invalidAppReferenceError(classified.raw);
  }
}

export async function resolveLocalPathIfPresent(
  input: string,
): Promise<string> {
  if (/^ipfs:\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)!.uri;
  }
  rejectUnsupportedUri(input);
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  const candidate = resolve(input);
  if (
    input.toLowerCase().endsWith(".car") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith(".\\") ||
    input.startsWith("..\\") ||
    input === "." ||
    input === ".." ||
    (isAbsolute(input) && !(input.startsWith("/") && !input.startsWith("//")))
  ) {
    return candidate;
  }
  try {
    await lstat(candidate);
    return candidate;
  } catch {
    return input;
  }
}

export function resolveLocalBindingTarget(input: string): string {
  if (/^ipfs:\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)?.uri ?? input;
  }
  rejectUnsupportedUri(input);
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  return resolve(input);
}

export async function resolveOpenOrExecTarget(input: string): Promise<string> {
  if (/^ipfs:\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)!.uri;
  }
  rejectUnsupportedUri(input);
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  const candidate = resolve(input);
  if (
    input.toLowerCase().endsWith(".car") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith(".\\") ||
    input.startsWith("..\\") ||
    input === "." ||
    input === ".." ||
    input.startsWith("/") ||
    isAbsolute(input)
  ) {
    try {
      await lstat(candidate);
    } catch {
      throw new HostError(
        `Local path does not exist: ${candidate}.`,
        1,
        "ENOENT",
      );
    }
    return candidate;
  }
  try {
    await lstat(candidate);
    return candidate;
  } catch {
    if (input.includes(":")) {
      return input;
    }
    throw new HostError(
      `Local path does not exist: ${candidate}.`,
      1,
      "ENOENT",
    );
  }
}
