import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { HostError, type Authority } from "@ipab/host-client";

export const ROSTER_JWS_TYP = "ipab-roster-v1+jws";
export const DECISION_JWS_TYP = "ipab-decision-v1+jws";
export const MAX_U64 = 18446744073709551615n;

export interface Ed25519PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

export interface Ed25519PrivateJwk extends Ed25519PublicJwk {
  readonly d: string;
}

export interface GeneratedEd25519Keypair {
  readonly publicJwk: Ed25519PublicJwk;
  readonly privateJwk: Ed25519PrivateJwk;
  readonly keyId: string;
}

export interface VerifiedJwsHeader {
  readonly alg: "EdDSA";
  readonly kid: string;
  readonly typ: string;
}

export interface RosterMember {
  readonly deviceId: string;
  readonly key: Ed25519PublicJwk;
}

export interface RosterPayload {
  readonly root: string;
  readonly generation: string;
  readonly epoch: string;
  readonly members: readonly RosterMember[];
}

export interface DecisionPayload {
  readonly root: string;
  readonly epoch: string;
  readonly appCid: string;
  readonly deviceId: string | null;
  readonly action: "approve" | "revoke";
  readonly counter: string;
  readonly barrier?: string;
}

const CANONICAL_U64_RE = /^(?:0|[1-9][0-9]*)$/u;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCanonicalEd25519Coordinate(value: unknown): value is string {
  if (typeof value !== "string" || !BASE64URL_RE.test(value)) {
    return false;
  }
  const decoded = Buffer.from(value, "base64url");
  return decoded.byteLength === 32 && decoded.toString("base64url") === value;
}

function jwkFormatError(label: string): HostError {
  return new HostError(
    `Invalid ${label}: expected a valid Ed25519 JWK.`,
    1,
    "LOCAL_TRUST_INVALID_KEY",
    "state",
  );
}

export function parseEd25519PublicJwk(
  raw: unknown,
  label = "Ed25519 public JWK",
): Ed25519PublicJwk {
  if (!isPlainRecord(raw)) {
    throw jwkFormatError(label);
  }
  const keys = Object.keys(raw);
  if (keys.length !== 3) {
    throw jwkFormatError(label);
  }
  if (
    raw.kty !== "OKP" ||
    raw.crv !== "Ed25519" ||
    !isCanonicalEd25519Coordinate(raw.x)
  ) {
    throw jwkFormatError(label);
  }
  return {
    kty: "OKP",
    crv: "Ed25519",
    x: raw.x,
  };
}

export function parseEd25519PrivateJwk(
  raw: unknown,
  label = "Ed25519 private JWK",
): Ed25519PrivateJwk {
  if (!isPlainRecord(raw)) {
    throw jwkFormatError(label);
  }
  const keys = Object.keys(raw);
  if (keys.length !== 4) {
    throw jwkFormatError(label);
  }
  if (
    raw.kty !== "OKP" ||
    raw.crv !== "Ed25519" ||
    !isCanonicalEd25519Coordinate(raw.x) ||
    !isCanonicalEd25519Coordinate(raw.d)
  ) {
    throw jwkFormatError(label);
  }
  return {
    kty: "OKP",
    crv: "Ed25519",
    x: raw.x,
    d: raw.d,
  };
}

export function computeEd25519KeyId(pub: Ed25519PublicJwk): string {
  const canonical = JSON.stringify({
    crv: pub.crv,
    kty: pub.kty,
    x: pub.x,
  });
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

export function derivePublicJwkFromPrivate(
  priv: Ed25519PrivateJwk,
  label = "Ed25519 private JWK",
): Ed25519PublicJwk {
  try {
    const keyObj = createPrivateKey({
      key: { kty: priv.kty, crv: priv.crv, x: priv.x, d: priv.d },
      format: "jwk",
    });
    const derived = createPublicKey(keyObj).export({ format: "jwk" });
    const publicJwk = parseEd25519PublicJwk(derived, label);
    if (publicJwk.x !== priv.x) {
      throw jwkFormatError(label);
    }
    return publicJwk;
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw jwkFormatError(label);
  }
}

export function generateEd25519Keypair(): GeneratedEd25519Keypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const exportedPublic = publicKey.export({ format: "jwk" });
  const exportedPrivate = privateKey.export({ format: "jwk" });
  const publicJwk = parseEd25519PublicJwk(
    exportedPublic,
    "generated public JWK",
  );
  const privateJwk = parseEd25519PrivateJwk(
    exportedPrivate,
    "generated private JWK",
  );
  return {
    publicJwk,
    privateJwk,
    keyId: computeEd25519KeyId(publicJwk),
  };
}

export function parseU64(raw: unknown, label: string): bigint {
  if (typeof raw !== "string" || !CANONICAL_U64_RE.test(raw)) {
    throw new HostError(
      `Invalid ${label}: expected a canonical non-negative decimal integer string.`,
      1,
      "LOCAL_TRUST_INVALID_U64",
      "state",
    );
  }
  const value = BigInt(raw);
  if (value < 0n || value > MAX_U64) {
    throw new HostError(
      `Invalid ${label}: value exceeds U64 range.`,
      1,
      "LOCAL_TRUST_INVALID_U64",
      "state",
    );
  }
  return value;
}

export function formatU64(value: bigint, label: string): string {
  if (value < 0n || value > MAX_U64) {
    throw new HostError(
      `Invalid ${label}: value is outside U64 range.`,
      1,
      "LOCAL_TRUST_INVALID_U64",
      "state",
    );
  }
  return value.toString(10);
}

export function signEd25519Jws(
  typ: typeof ROSTER_JWS_TYP | typeof DECISION_JWS_TYP,
  keyId: string,
  privateJwk: Ed25519PrivateJwk,
  payload: Record<string, unknown>,
): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: keyId, typ }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const keyObj = createPrivateKey({
    key: {
      kty: privateJwk.kty,
      crv: privateJwk.crv,
      x: privateJwk.x,
      d: privateJwk.d,
    },
    format: "jwk",
  });
  const sigB64 = sign(
    null,
    Buffer.from(signingInput, "ascii"),
    keyObj,
  ).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

interface ParsedEd25519JwsParts {
  readonly header: VerifiedJwsHeader;
  readonly headerB64: string;
  readonly payloadB64: string;
  readonly sigBytes: Buffer;
}

function parseEd25519JwsParts(
  token: string,
  expectedTyp: string,
  expectedKid: string,
  label: string,
): ParsedEd25519JwsParts {
  const parts = token.split(".");
  if (
    parts.length !== 3 ||
    !parts.every((part) => part.length > 0 && BASE64URL_RE.test(part))
  ) {
    throw new HostError(
      `Invalid ${label}: malformed JWS compact serialization.`,
      1,
      "LOCAL_TRUST_INVALID_JWS",
      "state",
    );
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let headerRaw: unknown;
  try {
    headerRaw = JSON.parse(
      Buffer.from(headerB64, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw new HostError(
      `Invalid ${label}: malformed JWS header.`,
      1,
      "LOCAL_TRUST_INVALID_JWS",
      "state",
    );
  }

  if (
    !isPlainRecord(headerRaw) ||
    headerRaw.alg !== "EdDSA" ||
    headerRaw.typ !== expectedTyp ||
    headerRaw.kid !== expectedKid
  ) {
    throw new HostError(
      `Invalid ${label}: JWS header does not match expected algorithm, type, or key id.`,
      1,
      "LOCAL_TRUST_INVALID_JWS",
      "state",
    );
  }

  const sigBytes = Buffer.from(sigB64, "base64url");
  if (sigBytes.byteLength !== 64) {
    throw new HostError(
      `Invalid ${label}: JWS signature verification failed.`,
      1,
      "LOCAL_TRUST_INVALID_JWS",
      "state",
    );
  }

  return {
    header: {
      alg: "EdDSA",
      kid: expectedKid,
      typ: expectedTyp,
    },
    headerB64,
    payloadB64,
    sigBytes,
  };
}

function parseEd25519JwsPayload(payloadB64: string, label: string): unknown {
  try {
    return JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw new HostError(
      `Invalid ${label}: malformed JWS payload.`,
      1,
      "LOCAL_TRUST_INVALID_JWS",
      "state",
    );
  }
}

export function parseEd25519JwsUnverified(
  token: string,
  expectedTyp: string,
  expectedKid: string,
  label = "JWS",
): { readonly header: VerifiedJwsHeader; readonly payload: unknown } {
  const parsed = parseEd25519JwsParts(token, expectedTyp, expectedKid, label);
  return {
    header: parsed.header,
    payload: parseEd25519JwsPayload(parsed.payloadB64, label),
  };
}

export function verifyEd25519Jws(
  token: string,
  expectedTyp: string,
  expectedKid: string,
  publicJwk: Ed25519PublicJwk,
  label = "JWS",
): { readonly header: VerifiedJwsHeader; readonly payload: unknown } {
  const parsed = parseEd25519JwsParts(token, expectedTyp, expectedKid, label);
  const keyObj = createPublicKey({
    key: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x },
    format: "jwk",
  });
  const ok = verify(
    null,
    Buffer.from(`${parsed.headerB64}.${parsed.payloadB64}`, "ascii"),
    keyObj,
    parsed.sigBytes,
  );
  if (!ok) {
    throw new HostError(
      `Invalid ${label}: JWS signature verification failed.`,
      1,
      "LOCAL_TRUST_INVALID_JWS",
      "state",
    );
  }

  return {
    header: parsed.header,
    payload: parseEd25519JwsPayload(parsed.payloadB64, label),
  };
}

export function parseRosterPayload(raw: unknown): RosterPayload {
  if (!isPlainRecord(raw)) {
    throw new HostError(
      "Invalid roster payload: expected a JSON object.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  if (typeof raw.root !== "string" || !raw.root) {
    throw new HostError(
      "Invalid roster payload: missing root key id.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  const generation = formatU64(
    parseU64(raw.generation, "roster generation"),
    "roster generation",
  );
  const epoch = formatU64(parseU64(raw.epoch, "roster epoch"), "roster epoch");
  if (!Array.isArray(raw.members)) {
    throw new HostError(
      "Invalid roster payload: members must be an array.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  const members: RosterMember[] = raw.members.map((entry, idx) => {
    if (
      !isPlainRecord(entry) ||
      typeof entry.deviceId !== "string" ||
      !entry.deviceId
    ) {
      throw new HostError(
        `Invalid roster payload: member #${String(idx)} is missing deviceId.`,
        1,
        "LOCAL_TRUST_INVALID_ROSTER",
        "state",
      );
    }
    return {
      deviceId: entry.deviceId,
      key: parseEd25519PublicJwk(
        entry.key,
        `roster member #${String(idx)} public JWK`,
      ),
    };
  });
  return { root: raw.root, generation, epoch, members };
}

export function validateAuthorityMetadata(authority: Authority): {
  readonly root: string;
  readonly generation: string;
  readonly epoch: string;
} {
  if (
    !isPlainRecord(authority) ||
    typeof authority.root !== "string" ||
    !authority.root.trim()
  ) {
    throw new HostError(
      "Invalid trust authority: missing root key id.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  const generation = formatU64(
    parseU64(authority.generation, "authority generation"),
    "authority generation",
  );
  const epoch = formatU64(
    parseU64(authority.epoch, "authority epoch"),
    "authority epoch",
  );
  return { root: authority.root, generation, epoch };
}

export function verifyInstalledRoster(
  authority: Authority,
  rootKeyId: string,
  rootPublicJwk: Ed25519PublicJwk,
): RosterPayload {
  const meta = validateAuthorityMetadata(authority);
  if (meta.root !== rootKeyId) {
    throw new HostError(
      "Installed trust authority root does not match expected root key id.",
      1,
      "LOCAL_TRUST_ROOT_MISMATCH",
      "state",
    );
  }
  if (typeof authority.roster !== "string" || !authority.roster) {
    throw new HostError(
      "No roster is currently installed on the running Host.",
      1,
      "LOCAL_TRUST_NOT_ENROLLED",
      "state",
    );
  }
  const verified = verifyEd25519Jws(
    authority.roster,
    ROSTER_JWS_TYP,
    rootKeyId,
    rootPublicJwk,
    "installed roster",
  );
  const roster = parseRosterPayload(verified.payload);
  if (
    roster.root !== rootKeyId ||
    roster.generation !== meta.generation ||
    roster.epoch !== meta.epoch
  ) {
    throw new HostError(
      "Installed roster payload does not match active trust authority metadata.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  return roster;
}

export function parseInstalledRosterUnverified(
  authority: Authority,
): RosterPayload {
  const meta = validateAuthorityMetadata(authority);
  if (typeof authority.roster !== "string" || !authority.roster) {
    throw new HostError(
      "No roster is currently installed on the running Host.",
      1,
      "LOCAL_TRUST_NOT_ENROLLED",
      "state",
    );
  }
  const parsed = parseEd25519JwsUnverified(
    authority.roster,
    ROSTER_JWS_TYP,
    meta.root,
    "installed roster",
  );
  const roster = parseRosterPayload(parsed.payload);
  if (
    roster.root !== meta.root ||
    roster.generation !== meta.generation ||
    roster.epoch !== meta.epoch
  ) {
    throw new HostError(
      "Installed roster payload does not match active trust authority metadata.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  return roster;
}

export function parseDecisionPayload(raw: unknown): DecisionPayload {
  if (!isPlainRecord(raw)) {
    throw new HostError(
      "Invalid decision payload: expected a JSON object.",
      1,
      "LOCAL_TRUST_INVALID_DECISION",
      "state",
    );
  }
  if (
    typeof raw.root !== "string" ||
    !raw.root ||
    typeof raw.appCid !== "string" ||
    !raw.appCid
  ) {
    throw new HostError(
      "Invalid decision payload: missing root or appCid.",
      1,
      "LOCAL_TRUST_INVALID_DECISION",
      "state",
    );
  }
  const deviceId =
    raw.deviceId === null || raw.deviceId === undefined
      ? null
      : typeof raw.deviceId === "string"
        ? raw.deviceId
        : null;
  if (
    raw.deviceId !== null &&
    raw.deviceId !== undefined &&
    typeof raw.deviceId !== "string"
  ) {
    throw new HostError(
      "Invalid decision payload: deviceId must be a string or null.",
      1,
      "LOCAL_TRUST_INVALID_DECISION",
      "state",
    );
  }
  if (raw.action !== "approve" && raw.action !== "revoke") {
    throw new HostError(
      "Invalid decision payload: action must be approve or revoke.",
      1,
      "LOCAL_TRUST_INVALID_DECISION",
      "state",
    );
  }
  const epoch = formatU64(
    parseU64(raw.epoch, "decision epoch"),
    "decision epoch",
  );
  const counter = formatU64(
    parseU64(raw.counter, "decision counter"),
    "decision counter",
  );
  const barrier =
    raw.barrier === undefined
      ? undefined
      : typeof raw.barrier === "string"
        ? raw.barrier
        : (() => {
            throw new HostError(
              "Invalid decision payload: barrier must be a string.",
              1,
              "LOCAL_TRUST_INVALID_DECISION",
              "state",
            );
          })();
  return {
    root: raw.root,
    epoch,
    appCid: raw.appCid,
    deviceId,
    action: raw.action,
    counter,
    ...(barrier !== undefined ? { barrier } : {}),
  };
}

export function quoteShellArg(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    if (/^[A-Za-z0-9_./:\\-]+$/u.test(value)) {
      return value;
    }
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface FormatHostRunCommandOptions {
  readonly trustRootPath?: string;
  readonly initTrust?: boolean;
  readonly platform?: NodeJS.Platform;
}

export function formatHostRunCommand(
  stateDir: string,
  options: FormatHostRunCommandOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const parts = [
    "ipab",
    "--state-dir",
    quoteShellArg(stateDir, platform),
    "host",
    "run",
  ];
  if (options.trustRootPath !== undefined) {
    parts.push("--trust-root", quoteShellArg(options.trustRootPath, platform));
    if (options.initTrust) {
      parts.push("--init-trust");
    }
  }
  return parts.join(" ");
}

export function formatNextHostRunCommand(
  stateDir: string,
  trustRootPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return formatHostRunCommand(stateDir, {
    trustRootPath,
    initTrust: true,
    platform,
  });
}
