import {
  createHash,
  createPublicKey,
  verify,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { parseStrictJson, RemoteError } from "@ipab/host-client";

export const DIRECTORY_DOMAIN_SEPARATOR = "ipab.gateway.members.v1\n";
export const MAX_DIRECTORY_BYTES = 2 * 1024 * 1024;
export const MAX_DIRECTORY_MEMBERS = 256;
export const MAX_LEAF_CERT_BYTES = 8 * 1024;
export const MAX_DIRECTORY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const ROSTER_JWS_TYP = "ipab-roster-v1+jws";

const U64_MAX = (1n << 64n) - 1n;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const UTC_RFC3339_SECONDS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

export interface DirectoryMemberEntry {
  readonly deviceId: string;
  readonly memberX: string;
  readonly certDer: Buffer;
  readonly certPem: string;
  readonly certSha256: string;
  readonly sanDns: string;
  readonly cert: X509Certificate;
}

export interface VerifiedGatewayDirectory {
  readonly v: 1;
  readonly root: string;
  readonly serial: bigint;
  readonly minGeneration: bigint;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly directoryKeyFingerprint: string;
  readonly members: readonly DirectoryMemberEntry[];
  readonly membersByDeviceId: ReadonlyMap<string, DirectoryMemberEntry>;
  readonly membersByCertSha256: ReadonlyMap<string, DirectoryMemberEntry>;
}

export interface VerifyDirectoryOptions {
  readonly directorySigningPublicKey: KeyObject | string | Buffer;
  readonly expectedDirectoryKeyFingerprint: string;
  readonly expectedRoot: string;
  readonly minSerial?: bigint;
  readonly nowMs?: number;
}

export interface Ed25519PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

/**
 * Compute IPAB ABI KeyId from an Ed25519 public JWK:
 * base64url(SHA-256(canonical JSON {"crv":"Ed25519","kty":"OKP","x":"..."})).
 */
export function computeRootKeyIdFromJwk(jwk: Ed25519PublicJwk): string {
  const canonical = JSON.stringify({
    crv: "Ed25519",
    kty: "OKP",
    x: jwk.x,
  });
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

const ALLOWED_ED25519_PUBLIC_JWK_KEYS = new Set(["kty", "crv", "x"]);
const PRIVATE_JWK_FIELDS = new Set([
  "d",
  "p",
  "q",
  "dp",
  "dq",
  "qi",
  "oth",
  "k",
]);

/**
 * Strictly validate an Ed25519 public JWK, rejecting any private JWK material
 * (`d`, `p`, `q`, `dp`, `dq`, `qi`, `oth`, `k`) or unexpected fields, and return
 * a clean `{ kty: "OKP", crv: "Ed25519", x }` object.
 */
export function sanitizeEd25519PublicJwk(jwk: unknown): Ed25519PublicJwk {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) {
    throw new RemoteError(
      "Pinned cold-root public JWK is missing or malformed.",
      "REMOTE_AUTH_FAILED",
    );
  }
  const rec = jwk as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (PRIVATE_JWK_FIELDS.has(key)) {
      throw new RemoteError(
        `Private JWK field "${key}" is forbidden in pinned cold-root public key.`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
    if (!ALLOWED_ED25519_PUBLIC_JWK_KEYS.has(key)) {
      throw new RemoteError(
        `Unexpected JWK field "${key}" in pinned cold-root public key.`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
  }
  if (rec.kty !== "OKP" || rec.crv !== "Ed25519" || typeof rec.x !== "string") {
    throw new RemoteError(
      "Pinned cold-root public JWK must be an Ed25519 OKP public key.",
      "REMOTE_AUTH_FAILED",
    );
  }
  const rawBytes = decodeBase64Url(rec.x, "rootPublicJwk.x");
  if (rawBytes.byteLength !== 32) {
    throw new RemoteError(
      "Pinned cold-root public JWK x must decode to 32 bytes.",
      "REMOTE_AUTH_FAILED",
    );
  }
  return { kty: "OKP", crv: "Ed25519", x: rec.x };
}

/**
 * Validate an Ed25519 public JWK, verify it is bound to `expectedRoot` (ABI KeyId),
 * and return its Node `KeyObject`. Fails closed on any mismatch or malformed key.
 */
export function verifyRootJwkMatchesId(
  jwk: unknown,
  expectedRoot: string,
): KeyObject {
  const typed = sanitizeEd25519PublicJwk(jwk);
  const computedId = computeRootKeyIdFromJwk(typed);
  if (computedId !== expectedRoot) {
    throw new RemoteError(
      `Pinned cold-root public JWK KeyId "${computedId}" does not match expected Authority root "${expectedRoot}".`,
      "REMOTE_ROOT_MISMATCH",
    );
  }
  try {
    return createPublicKey({ key: typed, format: "jwk" });
  } catch (err) {
    throw new RemoteError(
      `Failed to import pinned cold-root public JWK: ${err instanceof Error ? err.message : String(err)}`,
      "REMOTE_AUTH_FAILED",
    );
  }
}

export interface VerifiedRosterJws {
  readonly root: string;
  readonly generation: bigint;
  readonly epoch: bigint;
  readonly members: ReadonlySet<string>;
  readonly memberKeys: ReadonlyMap<string, string>;
  readonly rosterDigest: string;
  readonly rawRosterJws: string;
}

export function encodeBase64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function decodeBase64Url(input: string, label: string): Buffer {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    !BASE64URL_RE.test(input)
  ) {
    throw new RemoteError(
      `Invalid unpadded base64url encoding for ${label}.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  const buf = Buffer.from(input, "base64url");
  if (buf.toString("base64url") !== input) {
    throw new RemoteError(
      `Non-canonical base64url encoding for ${label}.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  return buf;
}

export function parseU64(raw: unknown, field: string): bigint {
  let value: bigint;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new RemoteError(
        `Field "${field}" must be a non-negative uint64.`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }
    value = BigInt(raw);
  } else if (typeof raw === "string") {
    if (!/^(?:0|[1-9]\d*)$/.test(raw)) {
      throw new RemoteError(
        `Field "${field}" must be a canonical decimal uint64 string.`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }
    value = BigInt(raw);
  } else if (typeof raw === "bigint") {
    value = raw;
  } else {
    throw new RemoteError(
      `Field "${field}" must be a uint64.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  if (value < 0n || value > U64_MAX) {
    throw new RemoteError(
      `Field "${field}" is out of uint64 range.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  return value;
}

export function deriveGatewaySanDns(deviceId: string): string {
  const hash = createHash("sha256").update(deviceId, "utf8").digest("hex");
  return `d-${hash}.ipab.invalid`;
}

export function computePublicKeySpkiSha256(key: KeyObject): string {
  const spki = key.export({ format: "der", type: "spki" });
  return createHash("sha256").update(spki).digest("hex");
}

export function computeCertSha256(der: Buffer): string {
  return createHash("sha256").update(der).digest("hex");
}

export function derToPem(der: Buffer, label = "CERTIFICATE"): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export function pemToDer(pem: string): Buffer {
  const stripped = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  return Buffer.from(stripped, "base64");
}

function assertExactKeys(
  obj: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const keys = Object.keys(obj);
  const expectedSet = new Set(expected);
  for (const key of keys) {
    if (!expectedSet.has(key)) {
      throw new RemoteError(
        `Unexpected field "${key}" in ${label}.`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }
  }
  for (const key of expected) {
    if (!(key in obj)) {
      throw new RemoteError(
        `Missing required field "${key}" in ${label}.`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }
  }
}

export function verifyLeafCertificate(
  certDer: Buffer,
  expectedDeviceId: string,
  nowMs = Date.now(),
): {
  cert: X509Certificate;
  sanDns: string;
  certSha256: string;
  certPem: string;
} {
  if (certDer.byteLength === 0 || certDer.byteLength > MAX_LEAF_CERT_BYTES) {
    throw new RemoteError(
      `Leaf certificate DER size (${String(certDer.byteLength)}) exceeds bounds (1..${String(MAX_LEAF_CERT_BYTES)}).`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certDer);
  } catch (err) {
    throw new RemoteError(
      `Invalid X.509 leaf certificate: ${err instanceof Error ? err.message : String(err)}`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  if (cert.ca) {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" must have CA:false.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  if (cert.issuer !== cert.subject || !cert.verify(cert.publicKey)) {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" must be self-signed with a valid signature.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const keyType = cert.publicKey.asymmetricKeyType;
  if (keyType !== "ec") {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" uses unsupported key type "${String(keyType)}"; expected dedicated P-256 EC key.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  const details = cert.publicKey.asymmetricKeyDetails;
  if (details?.namedCurve !== "prime256v1") {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" uses unsupported EC curve "${String(details?.namedCurve)}"; expected P-256.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const expectedSan = deriveGatewaySanDns(expectedDeviceId);
  const sanEntries = (cert.subjectAltName ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!sanEntries.includes(`DNS:${expectedSan}`)) {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" is missing required SAN DNS:${expectedSan}.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const validFromMs = Date.parse(cert.validFrom);
  const validToMs = Date.parse(cert.validTo);
  if (
    !Number.isFinite(validFromMs) ||
    !Number.isFinite(validToMs) ||
    nowMs < validFromMs ||
    nowMs >= validToMs
  ) {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" is not currently valid.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  // Verify EKU allows both serverAuth (1.3.6.1.5.5.7.3.1) and clientAuth (1.3.6.1.5.5.7.3.2).
  const keyUsage = cert.keyUsage as readonly string[] | undefined;
  if (
    keyUsage === undefined ||
    !keyUsage.includes("1.3.6.1.5.5.7.3.1") ||
    !keyUsage.includes("1.3.6.1.5.5.7.3.2")
  ) {
    throw new RemoteError(
      `Leaf certificate for "${expectedDeviceId}" must include both serverAuth and clientAuth EKU.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  return {
    cert,
    sanDns: expectedSan,
    certSha256: computeCertSha256(certDer),
    certPem: derToPem(certDer),
  };
}

function parsePublicKey(key: KeyObject | string | Buffer): KeyObject {
  if (typeof key === "string" || Buffer.isBuffer(key)) {
    return createPublicKey(key);
  }
  return key;
}

export function verifyDirectoryEnvelope(
  rawBytes: Buffer | string,
  options: VerifyDirectoryOptions,
): VerifiedGatewayDirectory {
  const buf =
    typeof rawBytes === "string" ? Buffer.from(rawBytes, "utf8") : rawBytes;
  if (buf.byteLength === 0 || buf.byteLength > MAX_DIRECTORY_BYTES) {
    throw new RemoteError(
      `Directory size (${String(buf.byteLength)}) exceeds maximum (${String(MAX_DIRECTORY_BYTES)} bytes).`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  let parsedEnvelope: unknown;
  try {
    parsedEnvelope = parseStrictJson(buf, MAX_DIRECTORY_BYTES);
  } catch (err) {
    throw new RemoteError(
      `Directory JSON is malformed: ${err instanceof Error ? err.message : String(err)}`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  if (
    typeof parsedEnvelope !== "object" ||
    parsedEnvelope === null ||
    Array.isArray(parsedEnvelope)
  ) {
    throw new RemoteError(
      "Directory envelope must be a JSON object.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const envObj = parsedEnvelope as Record<string, unknown>;
  assertExactKeys(envObj, ["payload", "signature"], "directory envelope");

  if (
    typeof envObj.payload !== "string" ||
    typeof envObj.signature !== "string"
  ) {
    throw new RemoteError(
      "Directory envelope payload and signature must be base64url strings.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const pubKey = parsePublicKey(options.directorySigningPublicKey);
  if (pubKey.asymmetricKeyType !== "ed25519") {
    throw new RemoteError(
      "Directory signing key N must be an Ed25519 public key.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const actualFingerprint = computePublicKeySpkiSha256(pubKey);
  if (
    actualFingerprint !== options.expectedDirectoryKeyFingerprint.toLowerCase()
  ) {
    throw new RemoteError(
      "Directory signing key N fingerprint does not match pinned Authority fingerprint.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const nRawSpki = pubKey.export({ format: "der", type: "spki" });
  const nRawEd25519 = nRawSpki.subarray(nRawSpki.length - 32);
  const nKeyB64Url = encodeBase64Url(nRawEd25519);

  if (
    nKeyB64Url === options.expectedRoot ||
    actualFingerprint === options.expectedRoot
  ) {
    throw new RemoteError(
      "Key-purpose isolation violated: directory signing key N must not equal cold root key R.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const sigBytes = decodeBase64Url(envObj.signature, "directory signature");
  if (sigBytes.byteLength !== 64) {
    throw new RemoteError(
      "Directory Ed25519 signature must be 64 bytes.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const signingInput = Buffer.concat([
    Buffer.from(DIRECTORY_DOMAIN_SEPARATOR, "utf8"),
    Buffer.from(envObj.payload, "ascii"),
  ]);
  if (!verify(null, signingInput, pubKey, sigBytes)) {
    throw new RemoteError(
      "Directory signature verification failed.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const payloadBytes = decodeBase64Url(envObj.payload, "directory payload");
  let parsedPayload: unknown;
  try {
    parsedPayload = parseStrictJson(payloadBytes, MAX_DIRECTORY_BYTES);
  } catch (err) {
    throw new RemoteError(
      `Directory payload JSON is malformed: ${err instanceof Error ? err.message : String(err)}`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  if (
    typeof parsedPayload !== "object" ||
    parsedPayload === null ||
    Array.isArray(parsedPayload)
  ) {
    throw new RemoteError(
      "Directory payload must be a JSON object.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const p = parsedPayload as Record<string, unknown>;
  assertExactKeys(
    p,
    ["v", "root", "serial", "minGeneration", "expiresAt", "members"],
    "directory payload",
  );

  if (p.v !== 1) {
    throw new RemoteError(
      `Unsupported directory version "${String(p.v)}"; expected 1.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  if (typeof p.root !== "string" || p.root !== options.expectedRoot) {
    throw new RemoteError(
      "Directory root does not match pinned Authority root.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const serial = parseU64(p.serial, "serial");
  if (options.minSerial !== undefined && serial < options.minSerial) {
    throw new RemoteError(
      `Directory serial ${serial.toString()} is older than minimum accepted serial ${options.minSerial.toString()}.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const minGeneration = parseU64(p.minGeneration, "minGeneration");

  if (
    typeof p.expiresAt !== "string" ||
    !UTC_RFC3339_SECONDS_RE.test(p.expiresAt)
  ) {
    throw new RemoteError(
      'Directory "expiresAt" must be a UTC RFC 3339 second-precision timestamp (YYYY-MM-DDTHH:MM:SSZ).',
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  const expiresAtMs = Date.parse(p.expiresAt);
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
    throw new RemoteError(
      `Directory expired at ${p.expiresAt}.`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  if (expiresAtMs - nowMs > MAX_DIRECTORY_TTL_MS) {
    throw new RemoteError(
      "Directory expiresAt exceeds maximum 90-day validity window.",
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  if (!Array.isArray(p.members)) {
    throw new RemoteError(
      'Directory "members" must be an array.',
      "REMOTE_DIRECTORY_INVALID",
    );
  }
  if (p.members.length > MAX_DIRECTORY_MEMBERS) {
    throw new RemoteError(
      `Directory member count (${String(p.members.length)}) exceeds maximum (${String(MAX_DIRECTORY_MEMBERS)}).`,
      "REMOTE_DIRECTORY_INVALID",
    );
  }

  const members: DirectoryMemberEntry[] = [];
  const membersByDeviceId = new Map<string, DirectoryMemberEntry>();
  const membersByCertSha256 = new Map<string, DirectoryMemberEntry>();

  for (const rawMember of p.members) {
    if (
      typeof rawMember !== "object" ||
      rawMember === null ||
      Array.isArray(rawMember)
    ) {
      throw new RemoteError(
        "Each directory member entry must be an object.",
        "REMOTE_DIRECTORY_INVALID",
      );
    }
    const m = rawMember as Record<string, unknown>;
    assertExactKeys(m, ["deviceId", "memberX", "certDer"], "directory member");
    if (
      typeof m.deviceId !== "string" ||
      !m.deviceId.trim() ||
      typeof m.memberX !== "string" ||
      !m.memberX.trim() ||
      typeof m.certDer !== "string"
    ) {
      throw new RemoteError(
        "Directory member fields must be nonempty strings.",
        "REMOTE_DIRECTORY_INVALID",
      );
    }

    if (m.memberX === nKeyB64Url || m.memberX === actualFingerprint) {
      throw new RemoteError(
        `Key-purpose isolation violated: directory signing key N must not equal member "${m.deviceId}" hot key.`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }

    if (membersByDeviceId.has(m.deviceId)) {
      throw new RemoteError(
        `Duplicate deviceId "${m.deviceId}" in directory.`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }

    const certDer = decodeBase64Url(
      m.certDer,
      `member "${m.deviceId}" certDer`,
    );
    const verifiedLeaf = verifyLeafCertificate(certDer, m.deviceId, nowMs);

    if (membersByCertSha256.has(verifiedLeaf.certSha256)) {
      throw new RemoteError(
        `Duplicate leaf certificate detected for member "${m.deviceId}".`,
        "REMOTE_DIRECTORY_INVALID",
      );
    }

    const entry: DirectoryMemberEntry = {
      deviceId: m.deviceId,
      memberX: m.memberX,
      certDer,
      certPem: verifiedLeaf.certPem,
      certSha256: verifiedLeaf.certSha256,
      sanDns: verifiedLeaf.sanDns,
      cert: verifiedLeaf.cert,
    };
    members.push(entry);
    membersByDeviceId.set(entry.deviceId, entry);
    membersByCertSha256.set(entry.certSha256, entry);
  }

  return {
    v: 1,
    root: p.root,
    serial,
    minGeneration,
    expiresAt: p.expiresAt,
    expiresAtMs,
    directoryKeyFingerprint: actualFingerprint,
    members,
    membersByDeviceId,
    membersByCertSha256,
  };
}

/**
 * Decode and cryptographically verify an L0 compact roster JWS (`typ: ipab-roster-v1+jws`, `alg: EdDSA`)
 * against a pinned Ed25519 cold root public key (or raw 32-byte base64url root key).
 */
export function verifyRosterJws(
  rawRosterJws: string,
  expectedRoot: string,
  rootPublicKey?: KeyObject | string | Buffer,
  options?: { readonly requireSignature?: boolean },
): VerifiedRosterJws {
  const parts = rawRosterJws.split(".");
  if (parts.length !== 3) {
    throw new RemoteError(
      "Roster JWS must be a 3-part compact JWS.",
      "REMOTE_AUTH_FAILED",
    );
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const headerBytes = decodeBase64Url(headerB64, "roster JWS header");
  const payloadBytes = decodeBase64Url(payloadB64, "roster JWS payload");
  const sigBytes = decodeBase64Url(sigB64, "roster JWS signature");

  let header: unknown;
  let payload: unknown;
  try {
    header = parseStrictJson(headerBytes, MAX_DIRECTORY_BYTES);
    payload = parseStrictJson(payloadBytes, MAX_DIRECTORY_BYTES);
  } catch (err) {
    throw new RemoteError(
      `Malformed roster JWS JSON: ${err instanceof Error ? err.message : String(err)}`,
      "REMOTE_AUTH_FAILED",
    );
  }

  if (
    typeof header !== "object" ||
    header === null ||
    Array.isArray(header) ||
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw new RemoteError(
      "Roster JWS header and payload must be JSON objects.",
      "REMOTE_AUTH_FAILED",
    );
  }

  const h = header as Record<string, unknown>;
  if (h.alg !== "EdDSA") {
    throw new RemoteError(
      `Unsupported roster JWS alg "${String(h.alg)}"; expected EdDSA.`,
      "REMOTE_AUTH_FAILED",
    );
  }
  if (h.typ !== ROSTER_JWS_TYP) {
    throw new RemoteError(
      `Unexpected roster JWS typ "${String(h.typ)}"; expected ${ROSTER_JWS_TYP}.`,
      "REMOTE_AUTH_FAILED",
    );
  }
  if (typeof h.kid === "string" && h.kid !== expectedRoot) {
    throw new RemoteError(
      "Roster JWS kid does not match pinned Authority root.",
      "REMOTE_AUTH_FAILED",
    );
  }

  if (rootPublicKey !== undefined) {
    const pubKey = parsePublicKey(rootPublicKey);
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
    if (!verify(null, signingInput, pubKey, sigBytes)) {
      throw new RemoteError(
        "Roster JWS Ed25519 signature verification failed.",
        "REMOTE_AUTH_FAILED",
      );
    }
  } else if (options?.requireSignature) {
    throw new RemoteError(
      "Pinned cold-root public key is required to verify remote roster JWS signature.",
      "REMOTE_AUTH_FAILED",
    );
  }

  const p = payload as Record<string, unknown>;
  const root =
    typeof p.root === "string"
      ? p.root
      : typeof h.kid === "string"
        ? h.kid
        : "";
  if (root !== expectedRoot) {
    throw new RemoteError(
      "Roster JWS root does not match pinned Authority root.",
      "REMOTE_AUTH_FAILED",
    );
  }

  const generation = parseU64(p.generation, "generation");
  const epoch = parseU64(p.epoch ?? 0n, "epoch");

  const members = new Set<string>();
  const memberKeys = new Map<string, string>();
  const rawMembers = Array.isArray(p.members)
    ? p.members
    : Array.isArray(p.devices)
      ? p.devices
      : null;
  if (!rawMembers) {
    throw new RemoteError(
      "Roster JWS payload is missing members list.",
      "REMOTE_AUTH_FAILED",
    );
  }
  for (const item of rawMembers) {
    if (typeof item === "string" && item.trim()) {
      members.add(item);
    } else if (
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item)
    ) {
      const obj = item as Record<string, unknown>;
      const id =
        typeof obj.deviceId === "string"
          ? obj.deviceId
          : typeof obj.id === "string"
            ? obj.id
            : typeof obj.keyId === "string"
              ? obj.keyId
              : null;
      if (id && id.trim()) {
        members.add(id);
        const keyObj = obj.key;
        if (
          keyObj !== null &&
          typeof keyObj === "object" &&
          !Array.isArray(keyObj)
        ) {
          const jwk = keyObj as Record<string, unknown>;
          if (
            jwk.kty === "OKP" &&
            jwk.crv === "Ed25519" &&
            typeof jwk.x === "string" &&
            jwk.x.length > 0
          ) {
            memberKeys.set(id, jwk.x);
          }
        }
      }
    }
  }

  const rosterDigest = createHash("sha256")
    .update(rawRosterJws, "utf8")
    .digest("hex");

  return {
    root,
    generation,
    epoch,
    members,
    memberKeys,
    rosterDigest,
    rawRosterJws,
  };
}
