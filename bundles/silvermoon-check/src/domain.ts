import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import {
  STAGE_IDS,
  type AcceptanceMode,
  type AcceptancePolicy,
  type Files,
  type ProjectConfig,
  type StageId,
} from "./types.js";

export const maxBytes = 16 * 1024 * 1024;

export class SilvermoonError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SilvermoonError";
  }
}

export function invariant(
  condition: unknown,
  code: string,
  message: string,
): asserts condition {
  if (!condition) throw new SilvermoonError(code, message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && /\S/.test(value);
}

export function text(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  invariant(
    value !== undefined &&
      typeof value !== "function" &&
      typeof value !== "symbol",
    "invalid-json",
    "Undefined is not a JSON value.",
  );
  return JSON.stringify(value);
}

/** RFC 8785 §§3.2.2–3.2.3: ECMAScript serialization and UTF-16 key order. */
export function jcs(value: unknown): string {
  const validate = (item: unknown): void => {
    if (typeof item === "number")
      invariant(
        Number.isFinite(item),
        "invalid-json",
        "JCS forbids non-finite numbers.",
      );
    else if (typeof item === "string")
      invariant(
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
          item,
        ),
        "invalid-json",
        "JCS forbids lone Unicode surrogates.",
      );
    else if (Array.isArray(item)) item.forEach(validate);
    else if (item !== null && typeof item === "object")
      for (const [key, child] of Object.entries(item)) {
        validate(key);
        validate(child);
      }
    else
      invariant(
        item === null || typeof item === "boolean",
        "invalid-json",
        "Expected an I-JSON value.",
      );
  };
  validate(value);
  return canonical(value);
}

export function digest(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export function language(value: string): string {
  try {
    const [tag] = Intl.getCanonicalLocales(value);
    invariant(
      tag && tag === value,
      "language",
      "Use a canonical BCP 47 content language.",
    );
    return tag;
  } catch (cause) {
    if (cause instanceof SilvermoonError) throw cause;
    throw new SilvermoonError("language", "Invalid BCP 47 content language.");
  }
}

export function yamlObject(source: string): unknown {
  const doc = parseDocument(source, { uniqueKeys: true });
  invariant(!doc.errors.length, "config", "Invalid YAML configuration.");
  return doc.toJS({ maxAliasCount: 0 }) as unknown;
}

export function repositoryIdentity(value: string): string | undefined {
  if (/^[\w.-]+\/[\w.-]+$/.test(value) && !value.endsWith(".git")) return value;
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
    value,
  )?.[1];
}

function parseAcceptancePolicy(value: unknown): AcceptancePolicy {
  invariant(
    isRecord(value),
    "config",
    "checkpointAcceptance must be a mapping of stage IDs to consensus/delegated.",
  );
  const allowedKeys = new Set<string>(STAGE_IDS);
  const result: Partial<Record<StageId, AcceptanceMode>> = {};
  for (const [key, mode] of Object.entries(value)) {
    invariant(
      allowedKeys.has(key),
      "config",
      `Unknown checkpointAcceptance key: ${key}`,
    );
    invariant(
      mode === "consensus" || mode === "delegated",
      "config",
      `Invalid acceptance mode for ${key}: expected consensus or delegated.`,
    );
    result[key as StageId] = mode;
  }
  return result;
}

export function projectConfig(source: string): ProjectConfig {
  const value = yamlObject(source);
  invariant(
    isRecord(value),
    "config",
    "Expected v2 config with primaryRepository, primaryBranch and optional preferredLanguage only.",
  );
  const allowedKeys = new Set([
    "version",
    "primaryRepository",
    "primaryBranch",
    "preferredLanguage",
    "checkpointAcceptance",
  ]);
  for (const key of Object.keys(value)) {
    invariant(
      allowedKeys.has(key),
      "config",
      `Unknown project configuration field: ${key}`,
    );
  }
  invariant(
    value.version === 2 &&
      isNonEmptyString(value.primaryRepository) &&
      isNonEmptyString(value.primaryBranch),
    "config",
    "Expected v2 config with primaryRepository, primaryBranch and optional preferredLanguage only.",
  );
  const identity = repositoryIdentity(value.primaryRepository);
  invariant(
    identity,
    "config",
    "primaryRepository must identify a GitHub owner/repository without URL credentials, query or fragment.",
  );
  invariant(
    !value.primaryBranch.startsWith("-") &&
      !/[\s~^:?*[\]\\]/.test(value.primaryBranch) &&
      !value.primaryBranch.includes("..") &&
      !value.primaryBranch.endsWith(".lock"),
    "config",
    "Invalid primary branch.",
  );
  let preferredLanguage: string | undefined;
  if (value.preferredLanguage !== undefined) {
    invariant(
      isNonEmptyString(value.preferredLanguage),
      "config",
      "preferredLanguage must be a non-empty BCP 47 language tag.",
    );
    preferredLanguage = language(value.preferredLanguage);
  }
  const checkpointAcceptance =
    value.checkpointAcceptance !== undefined
      ? parseAcceptancePolicy(value.checkpointAcceptance)
      : undefined;
  return {
    version: 2,
    primaryRepository: identity,
    primaryBranch: value.primaryBranch,
    ...(preferredLanguage !== undefined ? { preferredLanguage } : {}),
    ...(checkpointAcceptance !== undefined ? { checkpointAcceptance } : {}),
  };
}

export function userLanguage(source?: string): string | undefined {
  if (source === undefined) return undefined;
  const value = yamlObject(source);
  invariant(
    isRecord(value),
    "config",
    "Invalid user config; expected version 1 and optional preferredLanguage (versionless compatibility is supported).",
  );
  const allowedKeys = new Set(["version", "preferredLanguage"]);
  for (const key of Object.keys(value)) {
    invariant(
      allowedKeys.has(key),
      "config",
      "Invalid user config; expected version 1 and optional preferredLanguage (versionless compatibility is supported).",
    );
  }
  invariant(
    value.version === undefined || value.version === 1,
    "config",
    "Invalid user config; expected version 1 and optional preferredLanguage (versionless compatibility is supported).",
  );
  if (value.preferredLanguage === undefined) return undefined;
  invariant(
    isNonEmptyString(value.preferredLanguage),
    "config",
    "Invalid user config; preferredLanguage must be a non-empty string.",
  );
  return language(value.preferredLanguage);
}

export function validIdeaId(id: string): boolean {
  if (!/^[0-9]{12}[a-f0-9]{4}$/.test(id)) return false;
  const iso = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(8, 10)}:${id.slice(10, 12)}:00.000Z`;
  const date = new Date(iso);
  return (
    Number.isFinite(date.getTime()) &&
    date.toISOString() === iso &&
    id.slice(0, 4) !== "0000"
  );
}

export function safeRelative(path: string): boolean {
  return (
    path.length < 512 &&
    path
      .split("/")
      .every(
        (part) =>
          /^[^\\:]+$/.test(part) &&
          [...part].every((character) => character.charCodeAt(0) >= 32) &&
          part !== "." &&
          part !== ".." &&
          !part.endsWith(".") &&
          !part.endsWith(" ") &&
          !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      )
  );
}

export function requiredText(files: Files, path: string): string {
  const bytes = files.get(path);
  invariant(
    bytes && bytes.byteLength <= 1024 * 1024,
    "layout",
    `Missing or oversized required file: ${path}`,
  );
  const content = text(bytes);
  invariant(content.trim(), "layout", `Empty required file: ${path}`);
  return content;
}
