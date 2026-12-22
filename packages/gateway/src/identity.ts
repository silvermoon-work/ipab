import { spawnFile } from "./spawn-helper.js";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseStrictJson, RemoteError } from "@ipab/host-client";
import {
  computeCertSha256,
  computePublicKeySpkiSha256,
  decodeBase64Url,
  deriveGatewaySanDns,
  derToPem,
  pemToDer,
  sanitizeEd25519PublicJwk,
  verifyDirectoryEnvelope,
  verifyLeafCertificate,
  verifyRootJwkMatchesId,
  type Ed25519PublicJwk,
  type VerifiedGatewayDirectory,
} from "./directory.js";

export { sanitizeEd25519PublicJwk };

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION_RE = /^v[1-9]\d*$/;
const OPENSSL_3_RE = /^OpenSSL\s+3\.(\d+)\.(\d+)/;

/**
 * Host/L0-verified local membership projection (never bootstrapped or expanded from remote responses).
 */
export interface LocalVerifiedProjection {
  readonly root: string;
  readonly generation: string;
  readonly epoch: string;
  readonly rosterDigest: string;
  /** Locally verified map of deviceId -> Ed25519 JWK.x from local Host/L0. */
  readonly members: Readonly<Record<string, string>>;
}

/**
 * Monotonic remote rollback/divergence watermark, kept strictly separate from
 * `LocalVerifiedProjection`.
 */
export interface RemoteRosterWatermark {
  readonly root: string;
  readonly generation: string;
  readonly epoch: string;
  readonly rosterDigest: string;
}

export interface GatewayIdentityInstanceFile {
  readonly v: 1;
  readonly alias: string;
  readonly deviceId: string;
  readonly activeVersion: string;
  readonly expectedRoot?: string;
  readonly rootPublicJwk?: Ed25519PublicJwk;
  readonly directoryKeyFingerprint?: string;
  readonly lastDirectorySerial?: string;
  readonly localVerifiedProjection?: LocalVerifiedProjection;
  readonly remoteRosterWatermark?: RemoteRosterWatermark;
  readonly updatedAt: string;
}

export interface LoadedGatewayIdentity {
  readonly alias: string;
  readonly deviceId: string;
  readonly version: string;
  readonly sanDns: string;
  readonly certSha256: string;
  readonly certDer: Buffer;
  readonly certPem: string;
  readonly keyPem: string;
  readonly directoryRaw: Buffer | null;
  readonly directoryPublicKeyPem: string | null;
  readonly expectedRoot: string | null;
  readonly rootPublicJwk: Ed25519PublicJwk | null;
  readonly directoryKeyFingerprint: string | null;
  readonly lastDirectorySerial: bigint | null;
  readonly localVerifiedProjection: LocalVerifiedProjection | null;
  readonly remoteRosterWatermark: RemoteRosterWatermark | null;
}

export interface GatewayIdentitySummary {
  readonly alias: string;
  readonly deviceId: string;
  readonly version: string;
  readonly sanDns: string;
  readonly certSha256: string;
  readonly validFrom: string;
  readonly validTo: string;
  readonly hasDirectory: boolean;
  readonly expectedRoot: string | null;
  readonly directoryKeyFingerprint: string | null;
  readonly lastDirectorySerial: string | null;
}

export interface OpenSslCheckResult {
  readonly available: true;
  readonly versionLine: string;
  readonly major: 3;
  readonly minor: number;
  readonly patch: number;
}

export function validateIdentityAlias(alias: string): string {
  if (!ALIAS_RE.test(alias) || alias === "." || alias === "..") {
    throw new RemoteError(
      `Invalid gateway identity alias "${alias}"; expected 1-64 characters matching [A-Za-z0-9][A-Za-z0-9._-]*.`,
      "REMOTE_IDENTITY_INVALID",
    );
  }
  return alias;
}

export function resolveGatewayCredentialsRoot(
  env: NodeJS.ProcessEnv = process.env,
  overrideDir?: string,
): string {
  if (overrideDir) {
    return resolve(overrideDir);
  }
  if (env.IPAB_GATEWAY_CREDENTIALS_DIR) {
    return resolve(env.IPAB_GATEWAY_CREDENTIALS_DIR);
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(resolve(home), ".ipab", "credentials", "gateway");
}

function buildSanitizedOpenSslEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  if (env.PATH) clean.PATH = env.PATH;
  if (process.platform === "win32") {
    if (env.SystemRoot) clean.SystemRoot = env.SystemRoot;
    if (env.SYSTEMROOT) clean.SYSTEMROOT = env.SYSTEMROOT;
    if (env.WINDIR) clean.WINDIR = env.WINDIR;
    if (env.COMSPEC) clean.COMSPEC = env.COMSPEC;
  }
  return clean;
}

/**
 * Strictly verify that an OpenSSL 3.x CLI binary is available.
 * Fails closed on missing binary, OpenSSL 1.x/4.x, or LibreSSL.
 */
export async function checkOpenSsl3(options?: {
  readonly opensslBin?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<OpenSslCheckResult> {
  const bin = options?.opensslBin ?? "openssl";
  let stdout: string;
  try {
    const res = await spawnFile(bin, ["version"], {
      env: buildSanitizedOpenSslEnv(options?.env),
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `exit code ${String(res.exitCode)}: ${res.stderr.trim()}`,
      );
    }
    stdout = res.stdout.trim();
  } catch (err) {
    throw new RemoteError(
      `OpenSSL 3.x is required to generate gateway identity certificates, but "${bin}" could not be executed: ${err instanceof Error ? err.message : String(err)}`,
      "OPENSSL_3_REQUIRED",
    );
  }

  const match = OPENSSL_3_RE.exec(stdout);
  if (!match) {
    throw new RemoteError(
      `OpenSSL 3.x is required for gateway identity generation; detected unsupported version "${stdout}".`,
      "OPENSSL_3_REQUIRED",
    );
  }
  return {
    available: true,
    versionLine: stdout,
    major: 3,
    minor: Number(match[1]),
    patch: Number(match[2]),
  };
}

async function assertNotSymlink(targetPath: string): Promise<void> {
  const st = await lstat(targetPath);
  if (st.isSymbolicLink()) {
    throw new RemoteError(
      `Gateway credential path must not be a symbolic link or reparse point: ${targetPath}`,
      "REMOTE_IDENTITY_INVALID",
    );
  }
  if (process.platform !== "win32") {
    if (typeof process.geteuid === "function" && st.uid !== process.geteuid()) {
      throw new RemoteError(
        `Gateway credential path is not owned by the current user: ${targetPath}`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
    const mode = st.mode & 0o777;
    if (st.isDirectory() && (mode & 0o077) !== 0) {
      throw new RemoteError(
        `Gateway credential directory has unsafe permissions (${mode.toString(8).padStart(4, "0")}): ${targetPath}`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
    if (st.isFile() && (mode & 0o077) !== 0) {
      throw new RemoteError(
        `Gateway credential file has unsafe permissions (${mode.toString(8).padStart(4, "0")}): ${targetPath}`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
  }
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700);
  }
  await assertNotSymlink(dirPath);
}

async function writeAtomicPrivateFile(
  filePath: string,
  content: Buffer | string,
): Promise<void> {
  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString("hex")}`;
  const fh = await open(tmpPath, "wx", 0o600);
  try {
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
  if (process.platform !== "win32") {
    await chmod(tmpPath, 0o600);
  }
  await rename(tmpPath, filePath);
}

const ALIAS_LOCK_FILE = ".instance.lock";
const ALIAS_LOCK_STALE_MS = 30_000;
const ALIAS_LOCK_TIMEOUT_MS = 5_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

interface AliasLockPayload {
  readonly pid?: unknown;
  readonly token?: unknown;
  readonly createdAt?: unknown;
}

function isLockPayloadStale(
  parsed: AliasLockPayload,
  mtimeMs: number,
  nowMs: number,
): boolean {
  if (nowMs - mtimeMs >= ALIAS_LOCK_STALE_MS) {
    return true;
  }
  if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
    return true;
  }
  return false;
}

async function readLockPayload(filePath: string): Promise<{
  readonly parsed: AliasLockPayload;
  readonly mtimeMs: number;
} | null> {
  try {
    const st = await lstat(filePath);
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as AliasLockPayload;
    return { parsed, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Ownership-safe stale-lock recovery:
 * 1. Inspects `.instance.lock` to verify it is genuinely stale (dead PID or expired mtime).
 * 2. Atomically renames `.instance.lock` -> `.instance.lock.stale.<rand>` so at most ONE
 *    waiter can claim the dead lock.
 * 3. Re-verifies the renamed file still holds the stale token/dead PID before removing it;
 *    if a live successor had replaced the lock before rename, restores it immediately.
 */
async function tryCleanStaleLock(lockPath: string): Promise<boolean> {
  const before = await readLockPayload(lockPath);
  if (!before) return false;
  const nowMs = Date.now();
  if (!isLockPayloadStale(before.parsed, before.mtimeMs, nowMs)) {
    return false;
  }
  const staleToken =
    typeof before.parsed.token === "string" ? before.parsed.token : null;
  const claimPath = `${lockPath}.stale.${randomBytes(8).toString("hex")}`;
  try {
    await rename(lockPath, claimPath);
  } catch {
    // Another waiter already claimed or released the lock.
    return false;
  }
  const claimed = await readLockPayload(claimPath);
  if (
    claimed &&
    !isLockPayloadStale(claimed.parsed, claimed.mtimeMs, Date.now()) &&
    (staleToken === null || claimed.parsed.token !== staleToken)
  ) {
    // A live successor created a new lock right before our rename; restore it safely.
    await rename(claimPath, lockPath).catch(() => {});
    return false;
  }
  await rm(claimPath, { force: true }).catch(() => {});
  return true;
}

/**
 * Ownership-safe release: only removes `.instance.lock` if its persisted `token`
 * still matches this caller's unique ownership token.
 */
async function releaseOwnedLock(
  lockPath: string,
  ownerToken: string,
): Promise<void> {
  const current = await readLockPayload(lockPath);
  if (!current || current.parsed.token !== ownerToken) {
    return;
  }
  const relPath = `${lockPath}.rel.${ownerToken}`;
  try {
    await rename(lockPath, relPath);
  } catch {
    return;
  }
  const moved = await readLockPayload(relPath);
  if (moved && moved.parsed.token !== ownerToken) {
    await rename(relPath, lockPath).catch(() => {});
    return;
  }
  await rm(relPath, { force: true }).catch(() => {});
}

/**
 * Acquire a cross-process ownership-safe exclusive lockfile (`O_CREAT | O_EXCL` via `"wx"`)
 * inside `aliasDir` around the full `read -> monotonic check -> temp-write -> atomic rename`
 * critical section.
 */
async function withAliasLock<T>(
  aliasDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = join(aliasDir, ALIAS_LOCK_FILE);
  const ownerToken = randomBytes(16).toString("hex");
  const deadline = Date.now() + ALIAS_LOCK_TIMEOUT_MS;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.writeFile(
          JSON.stringify({
            pid: process.pid,
            token: ownerToken,
            createdAt: Date.now(),
          }),
          "utf8",
        );
        await fh.sync();
      } finally {
        await fh.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      if (await tryCleanStaleLock(lockPath)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new RemoteError(
          `Timed out acquiring Gateway credential lock for "${aliasDir}".`,
          "REMOTE_IDENTITY_LOCK_TIMEOUT",
        );
      }
      attempt += 1;
      const delayMs = Math.min(25, 5 * attempt);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  try {
    return await fn();
  } finally {
    await releaseOwnedLock(lockPath, ownerToken).catch(() => {});
  }
}

type MonotonicRelation = "advance" | "same" | "rollback" | "divergence";

function membersEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const k of aKeys) {
    if (b[k] !== a[k]) {
      return false;
    }
  }
  return true;
}

function compareMonotonicProjection(
  prev: LocalVerifiedProjection | undefined,
  next: LocalVerifiedProjection,
): MonotonicRelation {
  if (!prev || prev.root !== next.root) {
    return "advance";
  }
  const prevGen = BigInt(prev.generation);
  const prevEpoch = BigInt(prev.epoch);
  const nextGen = BigInt(next.generation);
  const nextEpoch = BigInt(next.epoch);
  if (nextGen < prevGen || nextEpoch < prevEpoch) {
    return "rollback";
  }
  if (
    nextGen === prevGen &&
    (nextEpoch !== prevEpoch ||
      next.rosterDigest !== prev.rosterDigest ||
      !membersEqual(prev.members, next.members))
  ) {
    return "divergence";
  }
  if (
    nextGen === prevGen &&
    nextEpoch === prevEpoch &&
    next.rosterDigest === prev.rosterDigest &&
    membersEqual(prev.members, next.members)
  ) {
    return "same";
  }
  return "advance";
}

function assertKeyMatchesLeafForDevice(
  keyPem: string,
  certDer: Buffer,
  deviceId: string,
  nowMs?: number,
) {
  const verified = verifyLeafCertificate(certDer, deviceId, nowMs);
  const privKey = createPrivateKey(keyPem);
  const derivedPub = createPublicKey(privKey);
  const derivedSpki = derivedPub.export({ format: "der", type: "spki" });
  const certSpki = verified.cert.publicKey.export({
    format: "der",
    type: "spki",
  });
  if (!derivedSpki.equals(certSpki)) {
    throw new RemoteError(
      "Private key does not match the leaf certificate public key.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  return verified;
}

async function readInstanceFile(
  aliasDir: string,
): Promise<GatewayIdentityInstanceFile | null> {
  const instancePath = join(aliasDir, "instance.json");
  let raw: Buffer;
  try {
    await assertNotSymlink(instancePath);
    raw = await readFile(instancePath);
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
  const parsed = parseStrictJson(raw, 64 * 1024);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RemoteError(
      "Gateway instance.json is malformed.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    typeof obj.alias !== "string" ||
    typeof obj.deviceId !== "string" ||
    typeof obj.activeVersion !== "string" ||
    !VERSION_RE.test(obj.activeVersion)
  ) {
    throw new RemoteError(
      "Gateway instance.json has invalid schema.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const sanitizedRootPublicJwk =
    obj.rootPublicJwk !== undefined
      ? sanitizeEd25519PublicJwk(obj.rootPublicJwk)
      : undefined;
  const validatedProjection =
    obj.localVerifiedProjection !== undefined
      ? validateLocalVerifiedProjection(obj.localVerifiedProjection)
      : undefined;
  return {
    ...(obj as unknown as GatewayIdentityInstanceFile),
    ...(sanitizedRootPublicJwk !== undefined
      ? { rootPublicJwk: sanitizedRootPublicJwk }
      : {}),
    ...(validatedProjection !== undefined
      ? { localVerifiedProjection: validatedProjection }
      : {}),
  };
}

function nextVersionName(current: string | null): string {
  if (!current) return "v1";
  const num = Number(current.slice(1));
  return `v${String(num + 1)}`;
}

async function generateLeafWithOpenSsl3(options: {
  readonly candidateDir: string;
  readonly deviceId: string;
  readonly opensslBin?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ keyPem: string; certDer: Buffer }> {
  await checkOpenSsl3({
    ...(options.opensslBin !== undefined
      ? { opensslBin: options.opensslBin }
      : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  const bin = options.opensslBin ?? "openssl";
  const keyPath = join(options.candidateDir, "key.pem");
  const certPemPath = join(options.candidateDir, "leaf.pem");
  const sanDns = deriveGatewaySanDns(options.deviceId);

  const res = await spawnFile(
    bin,
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "365",
      "-subj",
      `/CN=${sanDns}`,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      "keyUsage=critical,digitalSignature",
      "-addext",
      "extendedKeyUsage=serverAuth,clientAuth",
      "-addext",
      `subjectAltName=DNS:${sanDns}`,
      "-keyout",
      keyPath,
      "-out",
      certPemPath,
    ],
    {
      env: buildSanitizedOpenSslEnv(options.env),
      timeoutMs: 15_000,
      maxOutputBytes: 16_384,
    },
  );
  if (res.exitCode !== 0) {
    throw new RemoteError(
      `OpenSSL 3.x certificate generation failed (exit ${String(res.exitCode)}): ${res.stderr.trim()}`,
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const keyPem = await readFile(keyPath, "utf8");
  const certPem = await readFile(certPemPath, "utf8");
  const certDer = pemToDer(certPem);
  await rm(certPemPath, { force: true });
  return { keyPem, certDer };
}

export interface InitGatewayIdentityOptions {
  readonly alias: string;
  readonly deviceId: string;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly opensslBin?: string;
}

export async function initGatewayIdentity(
  options: InitGatewayIdentityOptions,
): Promise<GatewayIdentitySummary> {
  const alias = validateIdentityAlias(options.alias);
  if (!options.deviceId.trim()) {
    throw new RemoteError(
      "deviceId must be nonempty.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  await ensurePrivateDir(rootDir);
  const aliasDir = join(rootDir, alias);
  await ensurePrivateDir(aliasDir);

  const existing = await readInstanceFile(aliasDir);
  if (existing !== null) {
    throw new RemoteError(
      `Gateway identity "${alias}" already exists; use rotate or import instead.`,
      "REMOTE_IDENTITY_EXISTS",
    );
  }

  const version = "v1";
  const candidateDir = join(
    aliasDir,
    `.candidate-${randomBytes(6).toString("hex")}`,
  );
  await ensurePrivateDir(candidateDir);

  try {
    const { keyPem, certDer } = await generateLeafWithOpenSsl3({
      candidateDir,
      deviceId: options.deviceId,
      ...(options.opensslBin !== undefined
        ? { opensslBin: options.opensslBin }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    const verified = assertKeyMatchesLeafForDevice(
      keyPem,
      certDer,
      options.deviceId,
    );
    await writeAtomicPrivateFile(join(candidateDir, "key.pem"), keyPem);
    await writeAtomicPrivateFile(join(candidateDir, "leaf.der"), certDer);

    const versionDir = join(aliasDir, version);
    await rename(candidateDir, versionDir);

    const instance: GatewayIdentityInstanceFile = {
      v: 1,
      alias,
      deviceId: options.deviceId,
      activeVersion: version,
      updatedAt: new Date().toISOString(),
    };
    await writeAtomicPrivateFile(
      join(aliasDir, "instance.json"),
      JSON.stringify(instance, null, 2) + "\n",
    );

    return {
      alias,
      deviceId: options.deviceId,
      version,
      sanDns: verified.sanDns,
      certSha256: verified.certSha256,
      validFrom: verified.cert.validFrom,
      validTo: verified.cert.validTo,
      hasDirectory: false,
      expectedRoot: null,
      directoryKeyFingerprint: null,
      lastDirectorySerial: null,
    };
  } catch (err) {
    await rm(candidateDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export interface ImportGatewayIdentityOptions {
  readonly alias: string;
  readonly deviceId: string;
  readonly keyPem: string;
  readonly leafDer: Buffer;
  readonly directoryJson?: Buffer | string;
  readonly directoryPublicKeyPem?: string;
  readonly expectedRoot?: string;
  readonly rootPublicJwk?: Ed25519PublicJwk;
  readonly localVerifiedProjection?: LocalVerifiedProjection;
  readonly expectedDirectoryKeyFingerprint?: string;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}

export async function importGatewayIdentity(
  options: ImportGatewayIdentityOptions,
): Promise<GatewayIdentitySummary> {
  const alias = validateIdentityAlias(options.alias);
  if (!options.deviceId.trim()) {
    throw new RemoteError(
      "deviceId must be nonempty.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const verifiedLeaf = assertKeyMatchesLeafForDevice(
    options.keyPem,
    options.leafDer,
    options.deviceId,
    options.nowMs,
  );

  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  await ensurePrivateDir(rootDir);
  const aliasDir = join(rootDir, alias);
  await ensurePrivateDir(aliasDir);

  return withAliasLock(aliasDir, async () => {
    const existing = await readInstanceFile(aliasDir);
    const minSerial =
      existing?.lastDirectorySerial !== undefined
        ? BigInt(existing.lastDirectorySerial)
        : undefined;

    let verifiedDir: VerifiedGatewayDirectory | null = null;
    let dirPubPem: string | null = null;
    let dirFingerprint: string | null = null;
    const expectedRoot: string | null =
      options.expectedRoot ?? existing?.expectedRoot ?? null;
    const rawRootJwk = options.rootPublicJwk ?? existing?.rootPublicJwk ?? null;
    const rootPublicJwk: Ed25519PublicJwk | null =
      rawRootJwk !== null ? sanitizeEd25519PublicJwk(rawRootJwk) : null;

    if (rootPublicJwk !== null && expectedRoot !== null) {
      verifyRootJwkMatchesId(rootPublicJwk, expectedRoot);
    }

    const rawLocalProj =
      options.localVerifiedProjection ??
      existing?.localVerifiedProjection ??
      null;
    const localVerifiedProjection: LocalVerifiedProjection | null =
      rawLocalProj !== null
        ? validateLocalVerifiedProjection(rawLocalProj)
        : null;
    if (
      localVerifiedProjection !== null &&
      expectedRoot !== null &&
      localVerifiedProjection.root !== expectedRoot
    ) {
      throw new RemoteError(
        `Local verified projection root "${localVerifiedProjection.root}" does not match expected root "${expectedRoot}".`,
        "REMOTE_ROOT_MISMATCH",
      );
    }
    if (
      options.localVerifiedProjection !== undefined &&
      localVerifiedProjection !== null
    ) {
      const rel = compareMonotonicProjection(
        existing?.localVerifiedProjection,
        localVerifiedProjection,
      );
      if (rel === "rollback") {
        throw new RemoteError(
          `Refusing stale identity re-import: provided projection (gen=${localVerifiedProjection.generation}/epoch=${localVerifiedProjection.epoch}) is older than persisted projection (gen=${existing!.localVerifiedProjection!.generation}/epoch=${existing!.localVerifiedProjection!.epoch}).`,
          "REMOTE_ROSTER_ROLLBACK",
        );
      }
      if (rel === "divergence") {
        throw new RemoteError(
          `Refusing diverged identity re-import at generation ${localVerifiedProjection.generation}.`,
          "REMOTE_ROSTER_DIVERGENCE",
        );
      }
    }

    if (options.directoryJson !== undefined) {
      if (!options.directoryPublicKeyPem || !expectedRoot) {
        throw new RemoteError(
          "Importing a gateway directory requires directoryPublicKeyPem and expectedRoot.",
          "REMOTE_DIRECTORY_INVALID",
        );
      }
      const pubKeyObj = createPublicKey(options.directoryPublicKeyPem);
      const computedFp = computePublicKeySpkiSha256(pubKeyObj);
      dirFingerprint = (
        options.expectedDirectoryKeyFingerprint ?? computedFp
      ).toLowerCase();
      verifiedDir = verifyDirectoryEnvelope(options.directoryJson, {
        directorySigningPublicKey: pubKeyObj,
        expectedDirectoryKeyFingerprint: dirFingerprint,
        expectedRoot,
        ...(minSerial !== undefined ? { minSerial } : {}),
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      });
      dirPubPem = options.directoryPublicKeyPem;
    }

    const version = nextVersionName(existing?.activeVersion ?? null);
    const candidateDir = join(
      aliasDir,
      `.candidate-${randomBytes(6).toString("hex")}`,
    );
    await ensurePrivateDir(candidateDir);

    try {
      await writeAtomicPrivateFile(
        join(candidateDir, "key.pem"),
        options.keyPem,
      );
      await writeAtomicPrivateFile(
        join(candidateDir, "leaf.der"),
        options.leafDer,
      );
      if (options.directoryJson !== undefined && dirPubPem !== null) {
        await writeAtomicPrivateFile(
          join(candidateDir, "directory.json"),
          options.directoryJson,
        );
        await writeAtomicPrivateFile(
          join(candidateDir, "directory-key.pub.pem"),
          dirPubPem,
        );
      }

      const versionDir = join(aliasDir, version);
      await rename(candidateDir, versionDir);

      const instance: GatewayIdentityInstanceFile = {
        v: 1,
        alias,
        deviceId: options.deviceId,
        activeVersion: version,
        ...(expectedRoot ? { expectedRoot } : {}),
        ...(rootPublicJwk ? { rootPublicJwk } : {}),
        ...(dirFingerprint ? { directoryKeyFingerprint: dirFingerprint } : {}),
        ...(verifiedDir
          ? { lastDirectorySerial: verifiedDir.serial.toString() }
          : {}),
        ...(localVerifiedProjection ? { localVerifiedProjection } : {}),
        ...(existing?.remoteRosterWatermark
          ? { remoteRosterWatermark: existing.remoteRosterWatermark }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      await writeAtomicPrivateFile(
        join(aliasDir, "instance.json"),
        JSON.stringify(instance, null, 2) + "\n",
      );

      return {
        alias,
        deviceId: options.deviceId,
        version,
        sanDns: verifiedLeaf.sanDns,
        certSha256: verifiedLeaf.certSha256,
        validFrom: verifiedLeaf.cert.validFrom,
        validTo: verifiedLeaf.cert.validTo,
        hasDirectory: verifiedDir !== null,
        expectedRoot,
        directoryKeyFingerprint: dirFingerprint,
        lastDirectorySerial: verifiedDir ? verifiedDir.serial.toString() : null,
      };
    } catch (err) {
      await rm(candidateDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  });
}

export async function rotateGatewayIdentity(
  options: InitGatewayIdentityOptions,
): Promise<GatewayIdentitySummary> {
  const alias = validateIdentityAlias(options.alias);
  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  const aliasDir = join(rootDir, alias);
  await assertNotSymlink(aliasDir);
  return withAliasLock(aliasDir, async () => {
    const existing = await readInstanceFile(aliasDir);
    if (!existing) {
      throw new RemoteError(
        `Gateway identity "${alias}" does not exist.`,
        "REMOTE_IDENTITY_NOT_FOUND",
      );
    }
    const version = nextVersionName(existing.activeVersion);
    const candidateDir = join(
      aliasDir,
      `.candidate-${randomBytes(6).toString("hex")}`,
    );
    await ensurePrivateDir(candidateDir);

    try {
      const { keyPem, certDer } = await generateLeafWithOpenSsl3({
        candidateDir,
        deviceId: options.deviceId,
        ...(options.opensslBin !== undefined
          ? { opensslBin: options.opensslBin }
          : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
      const verified = assertKeyMatchesLeafForDevice(
        keyPem,
        certDer,
        options.deviceId,
      );
      await writeAtomicPrivateFile(join(candidateDir, "key.pem"), keyPem);
      await writeAtomicPrivateFile(join(candidateDir, "leaf.der"), certDer);

      const versionDir = join(aliasDir, version);
      await rename(candidateDir, versionDir);

      const instance: GatewayIdentityInstanceFile = {
        v: 1,
        alias,
        deviceId: options.deviceId,
        activeVersion: version,
        ...(existing.expectedRoot
          ? { expectedRoot: existing.expectedRoot }
          : {}),
        ...(existing.rootPublicJwk
          ? { rootPublicJwk: existing.rootPublicJwk }
          : {}),
        ...(existing.directoryKeyFingerprint
          ? { directoryKeyFingerprint: existing.directoryKeyFingerprint }
          : {}),
        ...(existing.lastDirectorySerial
          ? { lastDirectorySerial: existing.lastDirectorySerial }
          : {}),
        ...(existing.localVerifiedProjection
          ? { localVerifiedProjection: existing.localVerifiedProjection }
          : {}),
        ...(existing.remoteRosterWatermark
          ? { remoteRosterWatermark: existing.remoteRosterWatermark }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      await writeAtomicPrivateFile(
        join(aliasDir, "instance.json"),
        JSON.stringify(instance, null, 2) + "\n",
      );

      return {
        alias,
        deviceId: options.deviceId,
        version,
        sanDns: verified.sanDns,
        certSha256: verified.certSha256,
        validFrom: verified.cert.validFrom,
        validTo: verified.cert.validTo,
        hasDirectory: false,
        expectedRoot: existing.expectedRoot ?? null,
        directoryKeyFingerprint: existing.directoryKeyFingerprint ?? null,
        lastDirectorySerial: existing.lastDirectorySerial ?? null,
      };
    } catch (err) {
      await rm(candidateDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  });
}

export async function loadGatewayIdentity(options: {
  readonly alias: string;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Promise<LoadedGatewayIdentity> {
  const alias = validateIdentityAlias(options.alias);
  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  await assertNotSymlink(rootDir);
  const aliasDir = join(rootDir, alias);
  await assertNotSymlink(aliasDir);
  const instance = await readInstanceFile(aliasDir);
  if (!instance) {
    throw new RemoteError(
      `Gateway identity "${alias}" not found.`,
      "REMOTE_IDENTITY_NOT_FOUND",
    );
  }
  const versionDir = join(aliasDir, instance.activeVersion);
  await assertNotSymlink(versionDir);

  const keyPath = join(versionDir, "key.pem");
  const leafPath = join(versionDir, "leaf.der");
  await assertNotSymlink(keyPath);
  await assertNotSymlink(leafPath);

  const keyPem = await readFile(keyPath, "utf8");
  const certDer = await readFile(leafPath);
  const verified = assertKeyMatchesLeafForDevice(
    keyPem,
    certDer,
    instance.deviceId,
    options.nowMs,
  );

  let directoryRaw: Buffer | null = null;
  let directoryPublicKeyPem: string | null = null;
  const dirPath = join(versionDir, "directory.json");
  const dirPubPath = join(versionDir, "directory-key.pub.pem");
  try {
    await assertNotSymlink(dirPath);
    directoryRaw = await readFile(dirPath);
    await assertNotSymlink(dirPubPath);
    directoryPublicKeyPem = await readFile(dirPubPath, "utf8");
  } catch (err) {
    if (!(
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    )) {
      throw err;
    }
  }

  return {
    alias,
    deviceId: instance.deviceId,
    version: instance.activeVersion,
    sanDns: verified.sanDns,
    certSha256: computeCertSha256(certDer),
    certDer,
    certPem: derToPem(certDer),
    keyPem,
    directoryRaw,
    directoryPublicKeyPem,
    expectedRoot: instance.expectedRoot ?? null,
    rootPublicJwk: instance.rootPublicJwk ?? null,
    directoryKeyFingerprint: instance.directoryKeyFingerprint ?? null,
    lastDirectorySerial:
      instance.lastDirectorySerial !== undefined
        ? BigInt(instance.lastDirectorySerial)
        : null,
    localVerifiedProjection: instance.localVerifiedProjection ?? null,
    remoteRosterWatermark: instance.remoteRosterWatermark ?? null,
  };
}

const ALLOWED_PROJECTION_KEYS = new Set([
  "root",
  "generation",
  "epoch",
  "rosterDigest",
  "members",
]);

/**
 * Strictly validate a Host/L0-verified local projection shape.
 */
export function validateLocalVerifiedProjection(
  raw: unknown,
): LocalVerifiedProjection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RemoteError(
      "Local verified projection must be a JSON object.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_PROJECTION_KEYS.has(key)) {
      throw new RemoteError(
        `Unexpected field "${key}" in local verified projection.`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
  }
  if (
    typeof rec.root !== "string" ||
    !rec.root.trim() ||
    typeof rec.generation !== "string" ||
    !/^\d+$/.test(rec.generation) ||
    typeof rec.epoch !== "string" ||
    !/^\d+$/.test(rec.epoch) ||
    typeof rec.rosterDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(rec.rosterDigest) ||
    !rec.members ||
    typeof rec.members !== "object" ||
    Array.isArray(rec.members)
  ) {
    throw new RemoteError(
      "Local verified projection has invalid or missing fields.",
      "REMOTE_IDENTITY_INVALID",
    );
  }
  const members: Record<string, string> = {};
  for (const [devId, memberX] of Object.entries(
    rec.members as Record<string, unknown>,
  )) {
    if (!devId.trim() || typeof memberX !== "string" || !memberX.trim()) {
      throw new RemoteError(
        "Local verified projection members must map non-empty deviceId to Ed25519 JWK.x.",
        "REMOTE_IDENTITY_INVALID",
      );
    }
    const decoded = decodeBase64Url(memberX, `members[${devId}]`);
    if (decoded.byteLength !== 32) {
      throw new RemoteError(
        `Local verified projection memberX for "${devId}" must decode to 32 bytes.`,
        "REMOTE_IDENTITY_INVALID",
      );
    }
    members[devId] = memberX;
  }
  return {
    root: rec.root,
    generation: rec.generation,
    epoch: rec.epoch,
    rosterDigest: rec.rosterDigest,
    members,
  };
}

/**
 * Persist a Host/L0-verified local membership projection (never called with remote-only data).
 */
export async function writeLocalVerifiedProjection(options: {
  readonly alias: string;
  readonly projection: LocalVerifiedProjection;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const validated = validateLocalVerifiedProjection(options.projection);
  const alias = validateIdentityAlias(options.alias);
  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  await assertNotSymlink(rootDir);
  const aliasDir = join(rootDir, alias);
  try {
    await assertNotSymlink(aliasDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new RemoteError(
        `Gateway identity "${alias}" not found.`,
        "REMOTE_IDENTITY_NOT_FOUND",
      );
    }
    throw err;
  }
  await withAliasLock(aliasDir, async () => {
    const existing = await readInstanceFile(aliasDir);
    if (!existing) {
      throw new RemoteError(
        `Gateway identity "${alias}" not found.`,
        "REMOTE_IDENTITY_NOT_FOUND",
      );
    }
    const rel = compareMonotonicProjection(
      existing.localVerifiedProjection,
      validated,
    );
    if (rel === "rollback") {
      throw new RemoteError(
        `Refusing to downgrade persisted local verified projection (observed gen=${validated.generation}/epoch=${validated.epoch} < persisted gen=${existing.localVerifiedProjection!.generation}/epoch=${existing.localVerifiedProjection!.epoch}).`,
        "REMOTE_ROSTER_ROLLBACK",
      );
    }
    if (rel === "divergence") {
      throw new RemoteError(
        `Refusing to overwrite diverged local verified projection at generation ${validated.generation}.`,
        "REMOTE_ROSTER_DIVERGENCE",
      );
    }
    if (rel === "same") {
      return;
    }
    const nextInstance: GatewayIdentityInstanceFile = {
      ...existing,
      localVerifiedProjection: validated,
      updatedAt: new Date().toISOString(),
    };
    await writeAtomicPrivateFile(
      join(aliasDir, "instance.json"),
      JSON.stringify(nextInstance, null, 2) + "\n",
    );
  });
}

/**
 * Atomically refresh `localVerifiedProjection` across all local Gateway identities
 * whose pinned `expectedRoot` matches `options.projection.root`.
 * Serialized per-alias with `withAliasLock`: never downgrades an existing higher
 * `(generation, epoch)` projection across same-root instances sharing a credentials
 * directory, and rejects same-generation digest divergence.
 */
export async function syncLocalVerifiedProjectionsForRoot(options: {
  readonly projection: LocalVerifiedProjection;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const validated = validateLocalVerifiedProjection(options.projection);
  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  let entries: string[];
  try {
    await assertNotSymlink(rootDir);
    entries = await readdir(rootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return 0;
    }
    throw err;
  }
  let updated = 0;
  for (const name of entries) {
    if (!ALIAS_RE.test(name)) continue;
    const aliasDir = join(rootDir, name);
    try {
      const st = await lstat(aliasDir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const didWrite = await withAliasLock(aliasDir, async () => {
      let existing: GatewayIdentityInstanceFile | null;
      try {
        existing = await readInstanceFile(aliasDir);
      } catch {
        // Skip malformed/unrelated credential entries without breaking Host L0 refresh.
        return false;
      }
      if (!existing || existing.expectedRoot !== validated.root) return false;
      const rel = compareMonotonicProjection(
        existing.localVerifiedProjection,
        validated,
      );
      if (rel === "rollback" || rel === "same") {
        // Preserve highest projection across same-root instances; never downgrade.
        return false;
      }
      if (rel === "divergence") {
        throw new RemoteError(
          `Same-generation local projection divergence detected for alias "${name}" at generation ${validated.generation}.`,
          "REMOTE_ROSTER_DIVERGENCE",
        );
      }
      const nextInstance: GatewayIdentityInstanceFile = {
        ...existing,
        localVerifiedProjection: validated,
        updatedAt: new Date().toISOString(),
      };
      await writeAtomicPrivateFile(
        join(aliasDir, "instance.json"),
        JSON.stringify(nextInstance, null, 2) + "\n",
      );
      return true;
    });
    if (didWrite) {
      updated += 1;
    }
  }
  return updated;
}

/**
 * Advance the separate monotonic remote rollback/divergence watermark.
 * Serialized with `withAliasLock`. Never creates or expands `localVerifiedProjection`.
 */
export async function updateRemoteRosterWatermark(options: {
  readonly alias: string;
  readonly watermark: RemoteRosterWatermark;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const alias = validateIdentityAlias(options.alias);
  const rootDir = resolveGatewayCredentialsRoot(
    options.env,
    options.credentialsDir,
  );
  await assertNotSymlink(rootDir);
  const aliasDir = join(rootDir, alias);
  try {
    await assertNotSymlink(aliasDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new RemoteError(
        `Gateway identity "${alias}" not found.`,
        "REMOTE_IDENTITY_NOT_FOUND",
      );
    }
    throw err;
  }
  await withAliasLock(aliasDir, async () => {
    const existing = await readInstanceFile(aliasDir);
    if (!existing) {
      throw new RemoteError(
        `Gateway identity "${alias}" not found.`,
        "REMOTE_IDENTITY_NOT_FOUND",
      );
    }
    const prev = existing.remoteRosterWatermark;
    if (prev) {
      if (prev.root !== options.watermark.root) {
        throw new RemoteError(
          "Remote watermark root does not match existing persisted watermark.",
          "REMOTE_ROOT_MISMATCH",
        );
      }
      const prevGen = BigInt(prev.generation);
      const prevEpoch = BigInt(prev.epoch);
      const nextGen = BigInt(options.watermark.generation);
      const nextEpoch = BigInt(options.watermark.epoch);
      if (nextGen < prevGen || nextEpoch < prevEpoch) {
        throw new RemoteError(
          "Refusing to regress persisted remote roster watermark.",
          "REMOTE_ROSTER_ROLLBACK",
        );
      }
      if (
        nextGen === prevGen &&
        (nextEpoch !== prevEpoch ||
          options.watermark.rosterDigest !== prev.rosterDigest)
      ) {
        throw new RemoteError(
          "Refusing to overwrite diverged remote roster watermark at same generation.",
          "REMOTE_ROSTER_DIVERGENCE",
        );
      }
      if (
        nextGen === prevGen &&
        nextEpoch === prevEpoch &&
        options.watermark.rosterDigest === prev.rosterDigest
      ) {
        return;
      }
    }
    const nextInstance: GatewayIdentityInstanceFile = {
      ...existing,
      remoteRosterWatermark: options.watermark,
      updatedAt: new Date().toISOString(),
    };
    await writeAtomicPrivateFile(
      join(aliasDir, "instance.json"),
      JSON.stringify(nextInstance, null, 2) + "\n",
    );
  });
}

export async function showGatewayIdentity(options: {
  readonly alias: string;
  readonly credentialsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Promise<GatewayIdentitySummary> {
  const loaded = await loadGatewayIdentity(options);
  const verified = verifyLeafCertificate(
    loaded.certDer,
    loaded.deviceId,
    options.nowMs,
  );
  return {
    alias: loaded.alias,
    deviceId: loaded.deviceId,
    version: loaded.version,
    sanDns: loaded.sanDns,
    certSha256: loaded.certSha256,
    validFrom: verified.cert.validFrom,
    validTo: verified.cert.validTo,
    hasDirectory: loaded.directoryRaw !== null,
    expectedRoot: loaded.expectedRoot,
    directoryKeyFingerprint: loaded.directoryKeyFingerprint,
    lastDirectorySerial:
      loaded.lastDirectorySerial !== null
        ? loaded.lastDirectorySerial.toString()
        : null,
  };
}
