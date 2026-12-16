import type { ContentBundle } from "@ipab/bundle";
import { HostError, object } from "./errors.js";

export const discoveryResource = "ipab-discovery.v1.json";
export const discoveryResourcePath = `resources/${discoveryResource}`;

const maxDiscoveryBytes = 8 * 1024;
const maxDiscoveryTags = 16;
const maxSummaryLength = 280;
const tagPattern = /^[a-z0-9][a-z0-9._-]{0,31}$/;

const validModes = new Set<AppDiscoveryMode>(["viewer", "editor", "tool"]);
const validCapabilities = new Set<AppDiscoveryCapability>([
  "read",
  "edit",
  "create",
  "export",
  "collaborate",
]);
const allowedInputKeys = new Set(["mode", "capabilities", "tags", "summary"]);
const allowedSerializedKeys = new Set([
  "version",
  "mode",
  "capabilities",
  "tags",
  "summary",
]);

export type AppDiscoveryMode = "viewer" | "editor" | "tool";
export type AppDiscoveryCapability =
  "read" | "edit" | "create" | "export" | "collaborate";

export interface AppStaticDiscovery {
  readonly version: 1;
  readonly mode: AppDiscoveryMode | null;
  readonly capabilities: readonly AppDiscoveryCapability[];
  readonly tags: readonly string[];
  readonly summary: string | null;
}

export type DiscoveryDeclarationReadResult =
  | {
      readonly status: "declared";
      readonly discovery: AppStaticDiscovery;
      readonly error?: undefined;
    }
  | {
      readonly status: "missing";
      readonly discovery: null;
      readonly error?: undefined;
    }
  | {
      readonly status: "invalid";
      readonly discovery: null;
      readonly error: string;
    };

function codePointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeDiscoveryFields(
  data: Record<string, unknown>,
  allowNulls: boolean,
): AppStaticDiscovery {
  let mode: AppDiscoveryMode | null = null;
  if (data.mode !== undefined && !(allowNulls && data.mode === null)) {
    if (
      typeof data.mode !== "string" ||
      !validModes.has(data.mode as AppDiscoveryMode)
    ) {
      throw new HostError(
        'App discovery.mode must be one of "viewer", "editor", or "tool".',
      );
    }
    mode = data.mode as AppDiscoveryMode;
  }

  let capabilities: AppDiscoveryCapability[] = [];
  if (data.capabilities !== undefined) {
    if (!Array.isArray(data.capabilities)) {
      throw new HostError("App discovery.capabilities must be an array.");
    }
    const seen = new Set<AppDiscoveryCapability>();
    for (const item of data.capabilities) {
      if (
        typeof item !== "string" ||
        !validCapabilities.has(item as AppDiscoveryCapability)
      ) {
        throw new HostError(
          'App discovery.capabilities items must be one of "read", "edit", "create", "export", or "collaborate".',
        );
      }
      seen.add(item as AppDiscoveryCapability);
    }
    capabilities = [...seen].sort(codePointCompare);
  }

  let tags: string[] = [];
  if (data.tags !== undefined) {
    if (!Array.isArray(data.tags)) {
      throw new HostError("App discovery.tags must be an array.");
    }
    if (data.tags.length > maxDiscoveryTags) {
      throw new HostError(
        `App discovery.tags may contain at most ${String(maxDiscoveryTags)} items.`,
      );
    }
    const seen = new Set<string>();
    for (const item of data.tags) {
      if (typeof item !== "string" || !tagPattern.test(item)) {
        throw new HostError(
          "App discovery.tags items must match ^[a-z0-9][a-z0-9._-]{0,31}$.",
        );
      }
      seen.add(item);
    }
    tags = [...seen].sort(codePointCompare);
  }

  let summary: string | null = null;
  if (data.summary !== undefined && !(allowNulls && data.summary === null)) {
    if (typeof data.summary !== "string") {
      throw new HostError("App discovery.summary must be a string.");
    }
    const trimmed = data.summary.trim();
    if (!trimmed || trimmed.length > maxSummaryLength) {
      throw new HostError(
        `App discovery.summary must be a non-empty string of at most ${String(maxSummaryLength)} characters.`,
      );
    }
    summary = trimmed;
  }

  return {
    version: 1,
    mode,
    capabilities,
    tags,
    summary,
  };
}

export function buildDiscoveryDeclaration(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const data = object(value, "App discovery");
  if (Object.keys(data).some((key) => !allowedInputKeys.has(key))) {
    throw new HostError(
      "App discovery supports only mode, capabilities, tags, and summary.",
    );
  }
  const normalized = normalizeDiscoveryFields(data, false);
  return `${JSON.stringify({
    version: normalized.version,
    mode: normalized.mode,
    capabilities: normalized.capabilities,
    tags: normalized.tags,
    summary: normalized.summary,
  })}\n`;
}

export async function readDiscoveryDeclaration(
  bundle: Pick<ContentBundle, "files" | "readFile">,
  signal?: AbortSignal,
): Promise<DiscoveryDeclarationReadResult> {
  const invalid = (error: string): DiscoveryDeclarationReadResult => ({
    status: "invalid",
    discovery: null,
    error,
  });
  if (!bundle.files.includes(discoveryResourcePath)) {
    return bundle.files.some((file) =>
      file.startsWith(`${discoveryResourcePath}/`),
    )
      ? invalid(
          `App discovery resource "${discoveryResourcePath}" must be a file, not a directory.`,
        )
      : { status: "missing", discovery: null };
  }

  try {
    const stream = await bundle.readFile(
      discoveryResourcePath,
      signal ? { signal } : {},
    );
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const part of stream) {
      signal?.throwIfAborted();
      total += part.byteLength;
      if (total > maxDiscoveryBytes) {
        return invalid(
          `App discovery resource "${discoveryResourcePath}" exceeds maximum size of ${String(maxDiscoveryBytes)} bytes.`,
        );
      }
      chunks.push(part);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return invalid(
        `App discovery resource "${discoveryResourcePath}" must be a JSON object.`,
      );
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) {
      return invalid("App discovery.version must be 1.");
    }
    const unknownKeys = Object.keys(record).filter(
      (key) => !allowedSerializedKeys.has(key),
    );
    if (unknownKeys.length > 0) {
      return invalid(
        `App discovery contains unsupported field(s): ${unknownKeys.join(", ")}. Supported fields are version, mode, capabilities, tags, and summary.`,
      );
    }
    const discovery = normalizeDiscoveryFields(record, true);
    return { status: "declared", discovery };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return invalid(reason);
  }
}
