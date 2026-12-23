import { createPublicKey } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { HostError } from "@ipab/host-client";

const MAX_TRUST_ROOT_FILE_BYTES = 64 * 1024;
const ED25519_PUBLIC_KEY_BYTES = 32;

function invalidTrustRootError(trustRoot: string, reason: string): HostError {
  return new HostError(
    `Invalid --trust-root "${trustRoot}": ${reason}`,
    1,
    "INVALID_TRUST_ROOT",
    "startup",
    { trustRoot },
  );
}

/**
 * Validate that a `--trust-root` path points to an existing, readable regular file
 * containing a valid Ed25519 public JWK (`kty: "OKP"`, `crv: "Ed25519"`, canonical
 * 32-byte base64url `x`, and no private key material `d`).
 *
 * Runs before acquiring the workbench lock or spawning `ipab-kernel` so invalid
 * trust-root paths fail fast without leaving behind locks, state, or an orphan kernel.
 */
export async function validateTrustRootFile(trustRoot: string): Promise<void> {
  if (typeof trustRoot !== "string" || trustRoot.trim().length === 0) {
    throw invalidTrustRootError(trustRoot, "path must be a non-empty string.");
  }

  const resolvedPath = path.resolve(trustRoot);
  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code)
        : "UNKNOWN";
    throw invalidTrustRootError(
      trustRoot,
      `file does not exist or is not accessible (${code}).`,
    );
  }

  if (!fileStat.isFile()) {
    throw invalidTrustRootError(trustRoot, "path must be a regular file.");
  }
  if (fileStat.size === 0) {
    throw invalidTrustRootError(trustRoot, "file is empty.");
  }
  if (fileStat.size > MAX_TRUST_ROOT_FILE_BYTES) {
    throw invalidTrustRootError(
      trustRoot,
      `file exceeds maximum size of ${String(MAX_TRUST_ROOT_FILE_BYTES)} bytes.`,
    );
  }

  let rawText: string;
  try {
    rawText = await readFile(resolvedPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw invalidTrustRootError(trustRoot, `failed to read file: ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw invalidTrustRootError(trustRoot, "file is not valid JSON.");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidTrustRootError(
      trustRoot,
      "file must contain a JSON object representing an Ed25519 public JWK.",
    );
  }

  const record = parsed as Record<string, unknown>;
  if ("d" in record && record.d !== undefined) {
    throw invalidTrustRootError(
      trustRoot,
      'must be a public JWK without private key field "d".',
    );
  }
  if (record.kty !== "OKP" || record.crv !== "Ed25519") {
    throw invalidTrustRootError(
      trustRoot,
      'must be an Ed25519 public JWK with kty="OKP" and crv="Ed25519".',
    );
  }
  if (typeof record.x !== "string" || record.x.length === 0) {
    throw invalidTrustRootError(
      trustRoot,
      'Ed25519 public JWK is missing base64url public key field "x".',
    );
  }

  const decodedX = Buffer.from(record.x, "base64url");
  if (
    decodedX.length !== ED25519_PUBLIC_KEY_BYTES ||
    decodedX.toString("base64url") !== record.x
  ) {
    throw invalidTrustRootError(
      trustRoot,
      'Ed25519 public JWK field "x" must be a canonical 32-byte base64url value.',
    );
  }

  try {
    createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: record.x },
      format: "jwk",
    });
  } catch {
    throw invalidTrustRootError(
      trustRoot,
      "Ed25519 public JWK could not be imported as a valid public key.",
    );
  }
}
