import {
  IPAB_CAPABILITY_DECLARATION_MAX_BYTES,
  parseAppCapabilityDeclaration,
} from "@ipab/app-protocol/protocol";
import type { ContentBundle } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import { HostError } from "./errors.js";

const embed = "session.embed";
export const capabilityResource = "ipab-capabilities.v1.json";
const canonicalDeclaration = `{"version":1,"capabilities":["${embed}"]}\n`;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface AppCapabilityDeclaration {
  readonly status: "missing" | "invalid" | "declared";
  readonly requested: ReadonlySet<string>;
}

export function buildCapabilityDeclaration(value: unknown): string | undefined {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.length > 1 ||
    value.some((v) => v !== embed)
  )
    throw new HostError("App capabilities must be [] or [session.embed].");
  return value.length ? canonicalDeclaration : undefined;
}

export async function readCapabilityDeclaration(
  bundle: Pick<ContentBundle, "files" | "readFile">,
  signal?: AbortSignal,
): Promise<AppCapabilityDeclaration> {
  const path = `resources/${capabilityResource}`;
  const invalid: AppCapabilityDeclaration = {
    status: "invalid",
    requested: new Set(),
  };
  if (!bundle.files.includes(path))
    return bundle.files.some((file) => file.startsWith(`${path}/`))
      ? invalid
      : { status: "missing", requested: new Set() };

  const stream = await bundle.readFile(path, signal ? { signal } : {});
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for await (const part of stream) {
    totalBytes += part.byteLength;
    if (totalBytes > IPAB_CAPABILITY_DECLARATION_MAX_BYTES) return invalid;
    chunks.push(part);
  }
  try {
    const rawText = utf8Decoder.decode(Buffer.concat(chunks));
    const parsedJson: unknown = JSON.parse(rawText);
    const manifest = parseAppCapabilityDeclaration(parsedJson);
    return {
      status: "declared",
      requested: new Set(manifest.capabilities),
    };
  } catch {
    return invalid;
  }
}

function parseAllowlist(env: NodeJS.ProcessEnv): string[] | null {
  const raw = env.IPAB_SESSION_EMBED_ALLOWLIST?.trim();
  if (!raw) return [];
  const entries = raw.split(",").map((entry) => entry.trim());
  try {
    for (const entry of entries) {
      const cid = CID.parse(entry);
      if (cid.version !== 1 || CID.decode(cid.bytes).toString() !== entry)
        return null;
    }
  } catch {
    return null;
  }
  return entries;
}

export function snapshotEmbedPolicy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const entries = parseAllowlist(env);
  if (!entries)
    process.emitWarning(
      "Invalid IPAB_SESSION_EMBED_ALLOWLIST; ordinary App embedding disabled.",
    );
  return Object.freeze({
    IPAB_SESSION_EMBED_ALLOWLIST: entries?.join(",") ?? "",
  });
}

export function resolveEmbedGrant(
  env: NodeJS.ProcessEnv,
  appCid: string,
  declaration: AppCapabilityDeclaration,
): { granted: boolean; reason: string } {
  if (declaration.status === "invalid")
    return { granted: false, reason: "invalid-declaration" };
  if (declaration.status !== "declared" || !declaration.requested.has(embed))
    return { granted: false, reason: "not-declared" };
  const entries = parseAllowlist(env);
  if (!entries?.length) return { granted: false, reason: "policy-disabled" };
  return entries.includes(appCid)
    ? { granted: true, reason: "granted" }
    : { granted: false, reason: "not-listed" };
}
