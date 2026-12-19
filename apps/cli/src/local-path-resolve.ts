import { lstat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { CID } from "multiformats/cid";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "./app-reference.js";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import { HostError } from "./host-error.js";
import { parseNameReference } from "./name-reference.js";

export interface PreparedCliAppReference {
  readonly app: string;
  readonly appLocalFallbackPath?: string;
}

export async function prepareCliAppReference(
  input: string,
  options: {
    readonly verifyExplicitPathExists?: boolean;
    readonly allowLocalCwdFallback?: boolean;
  } = {},
): Promise<PreparedCliAppReference> {
  const classified = classifyAppReference(input);
  switch (classified.kind) {
    case "builtin":
      return rejectBuiltinAppReference(classified.raw);
    case "ipab-uri":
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
      if (options.allowLocalCwdFallback) {
        const candidate = resolve(classified.name);
        try {
          const stat = await lstat(candidate);
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            return { app: classified.name, appLocalFallbackPath: candidate };
          }
        } catch {
          /* No local fallback directory. */
        }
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
  if (/^(ipab|ipfs):\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)!.uri;
  }
  if (parseNameReference(input)) return input;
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
  if (/^(ipab|ipfs):\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)?.uri ?? input;
  }
  if (parseNameReference(input)) return input;
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  return resolve(input);
}

export async function resolveOpenOrExecTarget(
  input: string,
  explicitSwarm?: string,
): Promise<string> {
  if (/^(ipab|ipfs):\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)!.uri;
  }
  if (parseNameReference(input)) return input;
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
  if (input.startsWith("/") && !input.startsWith("//")) {
    try {
      await lstat(candidate);
      return candidate;
    } catch {
      if (!explicitSwarm) {
        throw new HostError(
          `Local path does not exist: ${candidate}. To target a Swarm path, use ipab://<swarm>${input} or pass --swarm.`,
          1,
          "ENOENT",
        );
      }
      return input.replace(/^\/+/, "");
    }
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
