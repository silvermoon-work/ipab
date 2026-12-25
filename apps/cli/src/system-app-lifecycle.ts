import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CarBlockIterator } from "@ipld/car/iterator";
import { openBundle } from "@ipab/bundle";
import {
  HostError,
  syntax,
  type L1HostStatusResponse,
  type Verdict,
  type WorkbenchClient,
} from "@ipab/host-client";
import { CID } from "multiformats/cid";
import { sha256 as mhSha256 } from "multiformats/hashes/sha2";
import {
  appInspect,
  appList,
  appSet,
  bindingFallbackInspect,
  bindingFallbackRm,
  bindingFallbackSet,
  bindingList,
  bindingRm,
  bindingSet,
  formatRouteKey,
  fsCat,
  uploadCarWithProbe,
} from "./kernel-content.js";
import {
  compareSemver,
  DEFAULT_RELEASE_MANIFEST_URL,
  evaluateSystemAppCompatibility,
  isValidCid,
  OFFICIAL_REDIRECT_ALLOWED_HOSTS,
  parseReleaseManifestJson,
  parseSystemAppManifestJson,
  selectReleaseManifestEntry,
  systemAppManifestMatchesReleaseEntry,
  validateSystemAppManifest,
  type CompatibilityResult,
  type HostCompatibilityTarget,
  type ReleaseManifest,
  type ReleaseManifestEntry,
  type SystemAppBinding,
  type SystemAppManifest,
} from "./system-app-manifest.js";

export const SYSTEM_APP_MANIFEST_PATH = "resources/system-app.json";
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_CAR_BYTES = 128 * 1024 * 1024; // 128 MiB
export const DEFAULT_MANIFEST_TIMEOUT_MS = 30_000;
export const DEFAULT_CAR_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const RECEIPT_ID_RE = /^rcpt_[0-9a-f]{24}$/;
const WORKBENCH_SCOPE_RE = /^workbench:[^:]+:[^:]+$/;

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface SystemAppVersionSnapshot {
  readonly cid: string | null;
  readonly version: string | null;
  readonly sha256: string | null;
  readonly carPath: string | null;
  readonly manifest: SystemAppManifest | null;
}

export type BindingPlanAction =
  | "create"
  | "switch-same-app"
  | "conflict-other-app"
  | "unchanged"
  | "cleanup-added"
  | "ambiguous-receipt";

export type ReceiptBindingOutcome =
  "pending" | "applied" | "conflict" | "failed" | "skipped" | "unchanged";

export interface SystemAppReceiptBindingEntry {
  readonly binding: SystemAppBinding;
  readonly route: string;
  readonly before: string | null;
  readonly expected: string | null;
  readonly target: string | null;
  readonly action: BindingPlanAction;
  readonly outcome: ReceiptBindingOutcome;
  readonly observedAfter: string | null;
  readonly provenNullToTarget: boolean;
  readonly error?: string;
}

export interface SystemAppReceipt {
  readonly format: 3;
  readonly receiptId: string;
  readonly operation: "install" | "upgrade" | "rollback";
  readonly status: "intent" | "partial" | "completed" | "failed";
  readonly workbenchScope: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly manifestSource: string | null;
  readonly from: SystemAppVersionSnapshot;
  readonly to: SystemAppVersionSnapshot & { readonly cid: string };
  readonly beforeHead: string | null;
  readonly afterRegistrationHead: string | null;
  readonly afterHead: string | null;
  readonly registrationOutcome:
    "pending" | "applied" | "unchanged" | "conflict" | "failed";
  readonly bindingsPolicy: "applied" | "skipped" | "partial";
  readonly bindingTransitions: readonly SystemAppReceiptBindingEntry[];
  readonly rollbackOfReceiptId?: string;
}

export interface BindingPlanItem {
  readonly binding: SystemAppBinding;
  readonly route: string;
  readonly action: BindingPlanAction;
  readonly currentAppCid: string | null;
  readonly targetAppCid: string | null;
  readonly willApply: boolean;
  readonly requiresSeparateCleanupConfirm?: boolean;
  readonly reason?: string;
}

export interface BindingApplyOutcome {
  readonly binding: SystemAppBinding;
  readonly route: string;
  readonly action: BindingPlanAction;
  readonly outcome: ReceiptBindingOutcome;
  readonly applied: boolean;
  readonly expectedAppCid: string | null;
  readonly observedAppCid: string | null;
  readonly reason?: string;
}

export interface EffectiveOpenRoute {
  readonly binding: SystemAppBinding;
  readonly route: string;
  readonly exactAppCid: string | null;
  readonly fallbackAppCid: string | null;
  readonly effectiveAppCid: string | null;
  readonly effectiveVia: "exact" | "fallback" | "none";
  readonly matchesRegistered: boolean;
  readonly note?: string;
}

export interface TrustVerdictSummary {
  readonly status: "evaluated" | "unavailable";
  readonly trusted?: boolean;
  readonly verdict?: Verdict;
  readonly reason?: string;
}

export interface SystemAppOperationItemResult {
  readonly name: string;
  readonly operation: "install" | "upgrade" | "rollback";
  readonly status: "applied" | "partial" | "up-to-date" | "dry-run" | "check";
  readonly workbenchScope: string;
  readonly receiptId: string | null;
  readonly receiptPath: string | null;
  readonly previousVersion: string | null;
  readonly previousCid: string | null;
  readonly previousSha256: string | null;
  readonly targetVersion: string;
  readonly targetCid: string;
  readonly observedCid: string | null;
  readonly sha256: string;
  readonly compatibility: CompatibilityResult;
  readonly rereadStatus: "ok" | "unknown";
  readonly rereadError?: string;
  readonly bindingsPlan: readonly BindingPlanItem[];
  readonly bindingsApplied: readonly BindingApplyOutcome[];
  readonly effectiveRoutes: readonly EffectiveOpenRoute[];
  readonly trust: TrustVerdictSummary | null;
  readonly previousTrust: TrustVerdictSummary | null;
  readonly targetTrust: TrustVerdictSummary | null;
  readonly trustByCid: Readonly<Record<string, TrustVerdictSummary>>;
  readonly nextCommands: readonly string[];
}

export interface SystemAppOperationResult {
  readonly kind: "system-app-lifecycle";
  readonly operation: "install" | "upgrade" | "rollback";
  readonly dryRun: boolean;
  readonly checkOnly: boolean;
  readonly manifestSource: string | null;
  readonly items: readonly SystemAppOperationItemResult[];
}

export interface SystemAppLifecycleDeps {
  readonly fetchImpl?: FetchLike;
  readonly manifestTimeoutMs?: number;
  readonly carTimeoutMs?: number;
  readonly maxManifestBytes?: number;
  readonly maxCarBytes?: number;
  readonly now?: () => Date;
  readonly confirmBindings?: (
    summary: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly confirmCleanupAddedBindings?: (
    summary: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly interactive?: boolean;
}

export interface InstallUpgradeOptions {
  readonly names?: readonly string[];
  readonly all?: boolean;
  readonly version?: string;
  readonly check?: boolean;
  readonly manifestUrl?: string;
  readonly manifestFile?: string;
  readonly applyBindings?: boolean;
  readonly noBindings?: boolean;
  readonly forceBindings?: boolean;
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface RollbackOptions {
  readonly name: string;
  readonly receipt?: string;
  readonly applyBindings?: boolean;
  readonly noBindings?: boolean;
  readonly cleanupAddedBindings?: boolean;
  readonly keepAddedBindings?: boolean;
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function combineSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal;
}

function assertHttpsUrl(
  urlText: string,
  allowedHosts: ReadonlySet<string> | null,
  label: string,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new HostError(`${label} is not a valid URL: "${urlText}".`);
  }
  if (parsed.protocol !== "https:") {
    throw new HostError(`${label} must use https://: "${urlText}".`);
  }
  if (allowedHosts && !allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new HostError(
      `${label} redirected to disallowed host "${parsed.hostname}".`,
    );
  }
  return parsed;
}

export async function fetchStrictHttpsBytes(
  urlText: string,
  options: {
    readonly fetchImpl?: FetchLike;
    readonly allowedHosts: ReadonlySet<string> | null;
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly label: string;
    readonly signal?: AbortSignal;
  },
): Promise<Uint8Array> {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  let currentUrl = assertHttpsUrl(
    urlText,
    options.allowedHosts,
    options.label,
  ).toString();

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const reqSignal = combineSignals(options.signal, options.timeoutMs);
    let response: Response;
    try {
      response = await doFetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: reqSignal,
        headers: {
          "user-agent": "ipab-cli-system-app",
          accept: "application/octet-stream, application/json",
        },
      });
    } catch (err) {
      throw new HostError(
        `Failed to fetch ${options.label} from ${currentUrl}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      if (redirects === MAX_REDIRECTS) {
        throw new HostError(
          `Too many redirects (>${String(MAX_REDIRECTS)}) while fetching ${options.label}.`,
        );
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new HostError(
          `Redirect response (${String(response.status)}) missing Location header for ${options.label}.`,
        );
      }
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = assertHttpsUrl(
        resolved,
        options.allowedHosts,
        options.label,
      ).toString();
      continue;
    }

    if (!response.ok) {
      throw new HostError(
        `Failed to fetch ${options.label} (${String(response.status)} ${response.statusText}) from ${currentUrl}.`,
      );
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        throw new HostError(
          `${options.label} exceeds maximum allowed size of ${String(options.maxBytes)} bytes.`,
        );
      }
    }

    if (!response.body) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > options.maxBytes) {
        throw new HostError(
          `${options.label} exceeds maximum allowed size of ${String(options.maxBytes)} bytes.`,
        );
      }
      return buf;
    }

    const reader =
      response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        const value = result.value;
        total += value.byteLength;
        if (total > options.maxBytes) {
          await reader.cancel();
          throw new HostError(
            `${options.label} exceeds maximum allowed size of ${String(options.maxBytes)} bytes.`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  throw new HostError(`Unreachable redirect loop for ${options.label}.`);
}

export async function loadReleaseManifest(
  options: {
    readonly manifestUrl?: string;
    readonly manifestFile?: string;
    readonly signal?: AbortSignal;
  },
  deps: SystemAppLifecycleDeps = {},
): Promise<{
  readonly manifest: ReleaseManifest;
  readonly source: string;
  readonly isOfficial: boolean;
}> {
  if (options.manifestUrl && options.manifestFile) {
    syntax("Cannot pass both --manifest-url and --manifest-file.");
  }

  if (options.manifestFile) {
    const absPath = resolve(options.manifestFile);
    const bytes = await readFile(absPath);
    const maxBytes = deps.maxManifestBytes ?? MAX_MANIFEST_BYTES;
    if (bytes.byteLength > maxBytes) {
      throw new HostError(
        `Manifest file "${absPath}" exceeds maximum allowed size of ${String(maxBytes)} bytes.`,
      );
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const manifest = parseReleaseManifestJson(text, {
      requireOfficialAssetUrls: false,
    });
    return { manifest, source: absPath, isOfficial: false };
  }

  const isOfficial = !options.manifestUrl;
  const url = options.manifestUrl ?? DEFAULT_RELEASE_MANIFEST_URL;
  const bytes = await fetchStrictHttpsBytes(url, {
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    allowedHosts: isOfficial ? OFFICIAL_REDIRECT_ALLOWED_HOSTS : null,
    timeoutMs: deps.manifestTimeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS,
    maxBytes: deps.maxManifestBytes ?? MAX_MANIFEST_BYTES,
    label: "release-manifest.json",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const manifest = parseReleaseManifestJson(text, {
    requireOfficialAssetUrls: isOfficial,
  });
  return { manifest, source: url, isOfficial };
}

export interface VerifiedSystemAppCar {
  readonly rootCid: CID;
  readonly blocks: ReadonlyMap<string, Uint8Array>;
  readonly sha256: string;
  readonly systemAppManifest: SystemAppManifest;
}

export async function verifySystemAppCarBytes(
  appName: string,
  carBytes: Uint8Array,
  expected: {
    readonly cid: string;
    readonly sha256?: string;
    readonly releaseEntry?: ReleaseManifestEntry;
  },
  signal?: AbortSignal,
): Promise<VerifiedSystemAppCar> {
  const actualSha = sha256Hex(carBytes);
  if (expected.sha256 !== undefined && actualSha !== expected.sha256) {
    throw new HostError(
      `CAR SHA-256 mismatch for "${appName}": expected ${expected.sha256}, got ${actualSha}.`,
    );
  }

  const iterator = await CarBlockIterator.fromBytes(carBytes);
  const roots = await iterator.getRoots();
  if (roots.length !== 1) {
    throw new HostError(
      `CAR for "${appName}" must contain exactly 1 root CID, found ${String(roots.length)}.`,
    );
  }
  const rootCid = roots[0]!.toV1();
  const expectedCid = CID.parse(expected.cid).toV1();
  if (rootCid.toString() !== expectedCid.toString()) {
    throw new HostError(
      `CAR root CID mismatch for "${appName}": expected ${expectedCid.toString()}, got ${rootCid.toString()}.`,
    );
  }

  const blocks = new Map<string, Uint8Array>();
  for await (const { cid, bytes } of iterator) {
    signal?.throwIfAborted();
    const v1 = cid.toV1();
    if (v1.multihash.code === mhSha256.code) {
      const digest = await mhSha256.digest(bytes);
      if (
        digest.digest.byteLength !== v1.multihash.digest.byteLength ||
        !digest.digest.every((b, idx) => b === v1.multihash.digest[idx])
      ) {
        throw new HostError(
          `Corrupt block digest in CAR for "${appName}" at ${v1.toString()}.`,
        );
      }
    }
    const key = v1.toString();
    const existing = blocks.get(key);
    if (existing) {
      if (
        existing.byteLength !== bytes.byteLength ||
        !existing.every((b, idx) => b === bytes[idx])
      ) {
        throw new HostError(
          `Conflicting duplicate block ${key} in CAR for "${appName}".`,
        );
      }
    } else {
      blocks.set(key, bytes);
    }
  }

  if (!blocks.has(rootCid.toString())) {
    throw new HostError(
      `CAR for "${appName}" is missing root block ${rootCid.toString()}.`,
    );
  }

  const bundle = await openBundle(rootCid, {
    resolveCid: (cid) => {
      const bytes = blocks.get(cid.toV1().toString());
      if (!bytes) {
        return Promise.reject(
          new HostError(
            `CAR for "${appName}" is missing referenced block ${cid.toString()}.`,
          ),
        );
      }
      return Promise.resolve(bytes);
    },
    ...(signal ? { signal } : {}),
  });

  if (!bundle.files.includes(SYSTEM_APP_MANIFEST_PATH)) {
    throw new HostError(
      `CAR for "${appName}" is missing ${SYSTEM_APP_MANIFEST_PATH}.`,
    );
  }
  const bundleEntry = (bundle.manifest as { readonly entry?: unknown }).entry;
  if (typeof bundleEntry === "string" && bundleEntry.length > 0) {
    const normalizedEntry = bundleEntry.replace(/^\.\/+/, "");
    if (!bundle.files.includes(normalizedEntry)) {
      throw new HostError(
        `CAR for "${appName}" declares manifest.entry "${bundleEntry}", which is missing from bundle files.`,
      );
    }
  }

  const stream = await bundle.readFile(
    SYSTEM_APP_MANIFEST_PATH,
    signal ? { signal } : {},
  );
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    total += chunk.byteLength;
    if (total > 256 * 1024) {
      throw new HostError(
        `${SYSTEM_APP_MANIFEST_PATH} in "${appName}" exceeds 256 KiB.`,
      );
    }
    chunks.push(chunk);
  }
  const manifestBytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    manifestBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(
    manifestBytes,
  );
  const systemAppManifest = parseSystemAppManifestJson(manifestText);

  if (expected.releaseEntry) {
    const diffs = systemAppManifestMatchesReleaseEntry(
      appName,
      systemAppManifest,
      expected.releaseEntry,
    );
    if (diffs.length > 0) {
      throw new HostError(
        `CAR ${SYSTEM_APP_MANIFEST_PATH} does not match release-manifest.json for "${appName}": ${diffs.join("; ")}.`,
      );
    }
  } else if (systemAppManifest.name !== appName) {
    throw new HostError(
      `CAR ${SYSTEM_APP_MANIFEST_PATH} name "${systemAppManifest.name}" does not match "${appName}".`,
    );
  }

  return {
    rootCid,
    blocks,
    sha256: actualSha,
    systemAppManifest,
  };
}

// ── Atomic Private Local Receipt & CAR Store ──

export function systemAppsDir(stateDir: string): string {
  return join(stateDir, "system-apps");
}

export function deriveWorkbenchScope(status: L1HostStatusResponse): string {
  const device = status.deviceId || "unknown-device";
  const stateHash = status.stateHash || "unknown-state";
  return `workbench:${device}:${stateHash}`;
}

export function generateReceiptId(): string {
  return `rcpt_${randomBytes(12).toString("hex")}`;
}

export function systemAppReceiptPath(
  stateDir: string,
  receiptId: string,
): string {
  if (!RECEIPT_ID_RE.test(receiptId)) {
    throw new HostError(`Invalid system-app receipt ID "${receiptId}".`);
  }
  return join(systemAppsDir(stateDir), "receipts", `${receiptId}.json`);
}

export function systemAppCarPath(stateDir: string, sha256: string): string {
  return join(systemAppsDir(stateDir), "cars", `${sha256}.car`);
}

async function atomicWritePrivateFile(
  filePath: string,
  content: Uint8Array | string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, { mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function isReceiptRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReceiptCid(value: unknown): value is string {
  return typeof value === "string" && isValidCid(value);
}

function isNullableReceiptCid(value: unknown): boolean {
  return value === null || isReceiptCid(value);
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isReceiptTimestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isOneOf(value: unknown, ...allowed: string[]): boolean {
  return typeof value === "string" && allowed.includes(value);
}

function isReceiptSnapshot(value: unknown): value is SystemAppVersionSnapshot {
  if (
    !isReceiptRecord(value) ||
    !isNullableReceiptCid(value.cid) ||
    !isNullableString(value.version) ||
    !(
      value.sha256 === null ||
      (typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256))
    ) ||
    !isNullableString(value.carPath)
  ) {
    return false;
  }
  if (value.manifest === null) return true;
  try {
    validateSystemAppManifest(value.manifest);
    return true;
  } catch {
    return false;
  }
}

function isReceiptBindingEntry(value: unknown): boolean {
  return (
    isReceiptRecord(value) &&
    isReceiptRecord(value.binding) &&
    (value.binding.kind === "fallback" ||
      (value.binding.kind === "schema" &&
        isReceiptCid(value.binding.schemaCid))) &&
    typeof value.route === "string" &&
    isNullableReceiptCid(value.before) &&
    isNullableReceiptCid(value.expected) &&
    isNullableReceiptCid(value.target) &&
    isOneOf(
      value.action,
      "create",
      "switch-same-app",
      "conflict-other-app",
      "unchanged",
      "cleanup-added",
      "ambiguous-receipt",
    ) &&
    isOneOf(
      value.outcome,
      "pending",
      "applied",
      "conflict",
      "failed",
      "skipped",
      "unchanged",
    ) &&
    isNullableReceiptCid(value.observedAfter) &&
    typeof value.provenNullToTarget === "boolean" &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isValidReceiptObject(
  rec: unknown,
  expectedReceiptId: string,
): rec is SystemAppReceipt {
  return (
    isReceiptRecord(rec) &&
    rec.format === 3 &&
    rec.receiptId === expectedReceiptId &&
    isOneOf(rec.operation, "install", "upgrade", "rollback") &&
    isOneOf(rec.status, "intent", "partial", "completed", "failed") &&
    typeof rec.workbenchScope === "string" &&
    WORKBENCH_SCOPE_RE.test(rec.workbenchScope) &&
    typeof rec.name === "string" &&
    rec.name.length > 0 &&
    isReceiptTimestamp(rec.createdAt) &&
    isReceiptTimestamp(rec.updatedAt) &&
    isNullableString(rec.manifestSource) &&
    isReceiptSnapshot(rec.from) &&
    isReceiptSnapshot(rec.to) &&
    isReceiptCid(rec.to.cid) &&
    isNullableReceiptCid(rec.beforeHead) &&
    isNullableReceiptCid(rec.afterRegistrationHead) &&
    isNullableReceiptCid(rec.afterHead) &&
    isOneOf(
      rec.registrationOutcome,
      "pending",
      "applied",
      "unchanged",
      "conflict",
      "failed",
    ) &&
    isOneOf(rec.bindingsPolicy, "applied", "skipped", "partial") &&
    Array.isArray(rec.bindingTransitions) &&
    rec.bindingTransitions.every(isReceiptBindingEntry) &&
    (rec.rollbackOfReceiptId === undefined ||
      (typeof rec.rollbackOfReceiptId === "string" &&
        RECEIPT_ID_RE.test(rec.rollbackOfReceiptId)))
  );
}

export async function readSystemAppReceiptById(
  stateDir: string,
  receiptId: string,
): Promise<SystemAppReceipt | null> {
  if (!RECEIPT_ID_RE.test(receiptId)) {
    throw new HostError(
      `Invalid receipt ID "${receiptId}". Expected format "rcpt_<24 hex chars>".`,
    );
  }
  const path = systemAppReceiptPath(stateDir, receiptId);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HostError(`Local system-app receipt at "${path}" is malformed.`);
  }
  if (
    isReceiptRecord(parsed) &&
    ("swarmScope" in parsed || parsed.format === 2)
  ) {
    throw new HostError(
      `Local system-app receipt at "${path}" uses an unsupported legacy format. Generate a new receipt with the current IPAB version.`,
    );
  }
  if (!isValidReceiptObject(parsed, receiptId)) {
    throw new HostError(`Local system-app receipt at "${path}" is malformed.`);
  }
  return parsed;
}

export async function listSystemAppReceipts(
  stateDir: string,
  filter?: {
    readonly workbenchScope?: string;
    readonly name?: string;
  },
): Promise<readonly SystemAppReceipt[]> {
  const dir = join(systemAppsDir(stateDir), "receipts");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const receipts: SystemAppReceipt[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".json")) continue;
    const receiptId = entry.slice(0, -".json".length);
    if (!RECEIPT_ID_RE.test(receiptId)) continue;
    try {
      const receipt = await readSystemAppReceiptById(stateDir, receiptId);
      if (!receipt) continue;
      if (
        filter?.workbenchScope &&
        receipt.workbenchScope !== filter.workbenchScope
      ) {
        continue;
      }
      if (filter?.name && receipt.name !== filter.name) {
        continue;
      }
      receipts.push(receipt);
    } catch {
      // Malformed receipt is skipped during listing; direct lookup reports it.
    }
  }
  receipts.sort((a, b) => {
    const cmp = b.createdAt.localeCompare(a.createdAt);
    return cmp !== 0 ? cmp : b.receiptId.localeCompare(a.receiptId);
  });
  return receipts;
}

export async function readLatestSystemAppReceipt(
  stateDir: string,
  workbenchScope: string,
  appName: string,
): Promise<SystemAppReceipt | null> {
  const list = await listSystemAppReceipts(stateDir, {
    workbenchScope,
    name: appName,
  });
  return list[0] ?? null;
}

export async function writeSystemAppReceipt(
  stateDir: string,
  receipt: SystemAppReceipt,
): Promise<string> {
  const path = systemAppReceiptPath(stateDir, receipt.receiptId);
  await atomicWritePrivateFile(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return path;
}

async function saveRetainedCar(
  stateDir: string,
  sha256: string,
  carBytes: Uint8Array,
): Promise<string> {
  const path = systemAppCarPath(stateDir, sha256);
  await atomicWritePrivateFile(path, carBytes);
  return path;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function readHeadCid(
  client: WorkbenchClient,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const snap = await client.content.snapshot(signal ? { signal } : undefined);
    return snap.headCid;
  } catch {
    return null;
  }
}

async function readInstalledSystemAppManifest(
  client: WorkbenchClient,
  appCid: string,
  signal?: AbortSignal,
): Promise<SystemAppManifest | null> {
  try {
    const res = await fsCat(
      client,
      { root: appCid, path: `/${SYSTEM_APP_MANIFEST_PATH}` },
      signal ? { signal } : {},
    );
    const text = new TextDecoder("utf-8", { fatal: true }).decode(res.bytes);
    return parseSystemAppManifestJson(text);
  } catch {
    return null;
  }
}

async function retainPreviousCarLocally(params: {
  readonly client: WorkbenchClient;
  readonly stateDir: string;
  readonly appName: string;
  readonly previousCid: string;
  readonly latestReceipt: SystemAppReceipt | null;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly carPath: string;
  readonly sha256: string;
  readonly manifest: SystemAppManifest | null;
}> {
  const { client, stateDir, appName, previousCid, latestReceipt, signal } =
    params;

  // Reuse an already-retained local CAR if it matches previousCid.
  const candidateCarPaths: Array<{ path: string; sha256: string | null }> = [];
  if (
    latestReceipt?.to.cid === previousCid &&
    latestReceipt.to.carPath !== null
  ) {
    candidateCarPaths.push({
      path: latestReceipt.to.carPath,
      sha256: latestReceipt.to.sha256,
    });
  }
  if (
    latestReceipt?.from.cid === previousCid &&
    latestReceipt.from.carPath !== null
  ) {
    candidateCarPaths.push({
      path: latestReceipt.from.carPath,
      sha256: latestReceipt.from.sha256,
    });
  }

  for (const cand of candidateCarPaths) {
    if (!(await fileExists(cand.path))) continue;
    try {
      const existingBytes = await readFile(cand.path);
      const verified = await verifySystemAppCarBytes(
        appName,
        existingBytes,
        {
          cid: previousCid,
          ...(cand.sha256 ? { sha256: cand.sha256 } : {}),
        },
        signal,
      );
      return {
        carPath: cand.path,
        sha256: verified.sha256,
        manifest: verified.systemAppManifest,
      };
    } catch {
      // Fall through to re-exporting from Host.
    }
  }

  // Export the previous bundle CAR directly from Host before any writes.
  let exportedCar: Uint8Array;
  try {
    const dl = await client.downloadCar({
      target: { root: previousCid, path: "/" },
      ...(signal ? { signal } : {}),
    });
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of dl.stream) {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > MAX_CAR_BYTES) {
        throw new Error(
          `Exported CAR exceeds maximum allowed size (${MAX_CAR_BYTES} bytes).`,
        );
      }
      chunks.push(buf);
    }
    exportedCar = new Uint8Array(Buffer.concat(chunks));
  } catch (err) {
    throw new HostError(
      `Cannot retain previous CAR for "${appName}" (${previousCid}) from Host before writing: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const sha = sha256Hex(exportedCar);
  let manifest: SystemAppManifest | null;
  try {
    const verified = await verifySystemAppCarBytes(
      appName,
      exportedCar,
      { cid: previousCid, sha256: sha },
      signal,
    );
    manifest = verified.systemAppManifest;
  } catch {
    // Previous app may have been an ad-hoc/non-system-app bundle without resources/system-app.json;
    // still retain its CAR bytes locally so rollback can restore its exact DAG.
    manifest = await readInstalledSystemAppManifest(
      client,
      previousCid,
      signal,
    );
  }
  const carPath = await saveRetainedCar(stateDir, sha, exportedCar);
  return { carPath, sha256: sha, manifest };
}

// ── Host Compatibility & Binding Diff Helpers ──

export function extractHostCompatibilityTarget(
  status: L1HostStatusResponse,
): HostCompatibilityTarget {
  return {
    kernelAbiVersion: status.kernel?.abiVersion ?? null,
    kernelVersion: status.kernel?.implementation.version ?? null,
    l1ApiVersion: status.l1ApiVersion ?? null,
  };
}

function bindingKey(b: SystemAppBinding): string {
  return b.kind === "fallback" ? "fallback" : `schema:${b.schemaCid}`;
}

function bindingFromKey(key: string): SystemAppBinding {
  if (key === "fallback") {
    return { kind: "fallback" };
  }
  if (key.startsWith("schema:")) {
    return { kind: "schema", schemaCid: key.slice("schema:".length) };
  }
  throw new HostError(`Unknown binding key "${key}".`);
}

export async function readCurrentBindingsMap(
  client: WorkbenchClient,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const list = await bindingList(client, signal ? { signal } : {});
  for (const item of list) {
    map.set(`schema:${item.schemaCid}`, item.appCid);
  }
  try {
    const fb = await bindingFallbackInspect(client, signal ? { signal } : {});
    map.set("fallback", fb.appCid);
  } catch (err) {
    if (!(err instanceof HostError && err.code === "NOT_FOUND")) {
      throw err;
    }
  }
  return map;
}

export function planBindingChanges(params: {
  readonly operation: "install" | "upgrade" | "rollback";
  readonly targetBindings: readonly SystemAppBinding[];
  readonly currentBindingsMap: ReadonlyMap<string, string>;
  readonly previousAppCid: string | null;
  readonly targetAppCid: string;
  readonly noBindings: boolean;
  readonly forceBindings: boolean;
  readonly rollbackSourceReceipt?: SystemAppReceipt;
  readonly cleanupAddedBindings?: boolean;
  readonly keepAddedBindings?: boolean;
}): BindingPlanItem[] {
  const items: BindingPlanItem[] = [];
  const seenKeys = new Set<string>();

  if (params.operation === "rollback") {
    const recordedFromB = params.previousAppCid;
    const recordedToA = params.targetAppCid;
    const receipt = params.rollbackSourceReceipt;
    const receiptIncomplete = receipt?.status === "intent";

    const transitionByKey = new Map<string, SystemAppReceiptBindingEntry>();
    if (receipt) {
      for (const entry of receipt.bindingTransitions) {
        transitionByKey.set(bindingKey(entry.binding), entry);
      }
    }

    // Collect every currently bound key pointing to B (including non-recommended & fallback)
    // plus every key recorded in the source receipt.
    const candidateKeys: string[] = [];
    for (const [k, v] of params.currentBindingsMap.entries()) {
      if (recordedFromB !== null && v === recordedFromB && !seenKeys.has(k)) {
        seenKeys.add(k);
        candidateKeys.push(k);
      }
    }
    if (receipt) {
      for (const entry of receipt.bindingTransitions) {
        const k = bindingKey(entry.binding);
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          candidateKeys.push(k);
        }
      }
    }
    candidateKeys.sort();

    for (const key of candidateKeys) {
      const binding = bindingFromKey(key);
      const route = formatRouteKey(binding);
      const currentAppCid = params.currentBindingsMap.get(key) ?? null;
      const receiptEntry = transitionByKey.get(key);

      if (currentAppCid === null) {
        // Absent stays absent: never resurrect deleted keys on rollback.
        items.push({
          binding,
          route,
          action: "unchanged",
          currentAppCid: null,
          targetAppCid: null,
          willApply: false,
          reason: "Route is currently unbound; preserved as absent.",
        });
        continue;
      }

      if (currentAppCid === recordedToA) {
        items.push({
          binding,
          route,
          action: "unchanged",
          currentAppCid,
          targetAppCid: recordedToA,
          willApply: false,
        });
        continue;
      }

      if (recordedFromB !== null && currentAppCid === recordedFromB) {
        const isPendingOrAmbiguous =
          receiptIncomplete || receiptEntry?.outcome === "pending";
        if (isPendingOrAmbiguous) {
          items.push({
            binding,
            route,
            action: "ambiguous-receipt",
            currentAppCid,
            targetAppCid: null,
            willApply: false,
            reason: `Source receipt "${receipt?.receiptId ?? "unknown"}" is incomplete (${receipt?.status ?? "unknown"}); manual reconciliation required.`,
          });
          continue;
        }

        if (receiptEntry?.provenNullToTarget === true) {
          const allowCleanup =
            !params.noBindings &&
            !params.keepAddedBindings &&
            Boolean(params.cleanupAddedBindings);
          items.push({
            binding,
            route,
            action: "cleanup-added",
            currentAppCid,
            targetAppCid: null,
            willApply: allowCleanup,
            requiresSeparateCleanupConfirm:
              !params.noBindings &&
              !params.keepAddedBindings &&
              !params.cleanupAddedBindings,
            reason: allowCleanup
              ? "Proven null->target addition from receipt; removing by CAS."
              : "Proven null->target addition from receipt; kept unless confirmed via --cleanup-added-bindings.",
          });
          continue;
        }

        // Any other route currently pointing to B (recommended, dropped, non-recommended, or fallback)
        // switches B -> A via CAS.
        items.push({
          binding,
          route,
          action: "switch-same-app",
          currentAppCid,
          targetAppCid: recordedToA,
          willApply: !params.noBindings,
        });
        continue;
      }

      // Custom / third-party binding C/D is never overwritten during rollback.
      items.push({
        binding,
        route,
        action: "conflict-other-app",
        currentAppCid,
        targetAppCid: recordedToA,
        willApply: false,
        reason: `Currently bound to ${currentAppCid}; preserved during rollback.`,
      });
    }

    return items;
  }

  // Install / Upgrade:
  // 1) Process all target recommended bindings.
  for (const binding of params.targetBindings) {
    const key = bindingKey(binding);
    seenKeys.add(key);
    const route = formatRouteKey(binding);
    const currentAppCid = params.currentBindingsMap.get(key) ?? null;

    if (currentAppCid === params.targetAppCid) {
      items.push({
        binding,
        route,
        action: "unchanged",
        currentAppCid,
        targetAppCid: params.targetAppCid,
        willApply: false,
      });
    } else if (currentAppCid === null) {
      items.push({
        binding,
        route,
        action: "create",
        currentAppCid: null,
        targetAppCid: params.targetAppCid,
        willApply: !params.noBindings,
      });
    } else if (
      params.previousAppCid !== null &&
      currentAppCid === params.previousAppCid
    ) {
      items.push({
        binding,
        route,
        action: "switch-same-app",
        currentAppCid,
        targetAppCid: params.targetAppCid,
        willApply: !params.noBindings,
      });
    } else {
      items.push({
        binding,
        route,
        action: "conflict-other-app",
        currentAppCid,
        targetAppCid: params.targetAppCid,
        willApply: !params.noBindings && params.forceBindings,
        reason: params.forceBindings
          ? `Overwriting binding currently owned by ${currentAppCid} (--force-bindings).`
          : `Currently bound to ${currentAppCid}; pass --force-bindings to overwrite.`,
      });
    }
  }

  // 2) On upgrade (A -> B), inspect ALL current bindings (dropped recommended, non-recommended,
  //    and fallback). Any route currently pointing to A switches A -> B via CAS; never delete.
  if (params.operation === "upgrade" && params.previousAppCid !== null) {
    const extraKeys: string[] = [];
    for (const [k, v] of params.currentBindingsMap.entries()) {
      if (v === params.previousAppCid && !seenKeys.has(k)) {
        seenKeys.add(k);
        extraKeys.push(k);
      }
    }
    extraKeys.sort();
    for (const key of extraKeys) {
      const binding = bindingFromKey(key);
      items.push({
        binding,
        route: formatRouteKey(binding),
        action: "switch-same-app",
        currentAppCid: params.previousAppCid,
        targetAppCid: params.targetAppCid,
        willApply: !params.noBindings,
        reason:
          "Existing route pointing to previous version; switching to new version by CAS.",
      });
    }
  }

  return items;
}

function formatBindingConfirmationPrompt(
  appName: string,
  plan: readonly BindingPlanItem[],
): string {
  const lines = [`Apply route bindings for system app "${appName}"?`];
  for (const item of plan) {
    if (!item.willApply || item.action === "cleanup-added") continue;
    if (item.action === "create") {
      lines.push(`  + ${item.route} -> ${item.targetAppCid}`);
    } else if (item.action === "switch-same-app") {
      lines.push(
        `  ~ ${item.route}: ${item.currentAppCid} -> ${item.targetAppCid}`,
      );
    } else if (item.action === "conflict-other-app") {
      lines.push(
        `  ! ${item.route}: ${item.currentAppCid} -> ${item.targetAppCid} (--force-bindings)`,
      );
    }
  }
  return lines.join("\n");
}

function formatCleanupConfirmationPrompt(
  appName: string,
  cleanupItems: readonly BindingPlanItem[],
): string {
  const lines = [
    `Remove route bindings that were newly added (null -> target) for "${appName}"?`,
  ];
  for (const item of cleanupItems) {
    lines.push(`  - ${item.route} (currently ${item.currentAppCid})`);
  }
  return lines.join("\n");
}

async function resolveBindingExecutionDecisions(
  appName: string,
  plan: readonly BindingPlanItem[],
  options: {
    readonly applyBindings?: boolean;
    readonly noBindings?: boolean;
    readonly cleanupAddedBindings?: boolean;
    readonly keepAddedBindings?: boolean;
    readonly yes?: boolean;
    readonly signal?: AbortSignal;
  },
  deps: SystemAppLifecycleDeps,
): Promise<{
  readonly executeStandard: boolean;
  readonly executeCleanup: boolean;
}> {
  if (options.noBindings) {
    return { executeStandard: false, executeCleanup: false };
  }

  const standardActionable = plan.filter(
    (p) => p.willApply && p.action !== "cleanup-added",
  );
  let executeStandard = false;
  if (standardActionable.length > 0) {
    if (options.applyBindings || options.yes) {
      executeStandard = true;
    } else if (deps.interactive && deps.confirmBindings) {
      executeStandard = await deps.confirmBindings(
        formatBindingConfirmationPrompt(appName, plan),
        options.signal,
      );
    } else {
      syntax(
        `Applying bindings for "${appName}" requires confirmation in non-interactive mode. Pass --yes, --apply-bindings, or --no-bindings.`,
      );
    }
  }

  const cleanupCandidates = plan.filter((p) => p.action === "cleanup-added");
  let executeCleanup = false;
  if (cleanupCandidates.length > 0) {
    if (options.keepAddedBindings) {
      executeCleanup = false;
    } else if (options.cleanupAddedBindings) {
      executeCleanup = true;
    } else if (deps.interactive && deps.confirmCleanupAddedBindings) {
      executeCleanup = await deps.confirmCleanupAddedBindings(
        formatCleanupConfirmationPrompt(appName, cleanupCandidates),
        options.signal,
      );
    } else {
      // Non-interactive default: keep proven additions and emit executable `ipab binding rm ... --expect <B>`.
      executeCleanup = false;
    }
  }

  return { executeStandard, executeCleanup };
}

function buildBindingCommand(
  binding: SystemAppBinding,
  kind: "set" | "rm",
  targetCid: string | null,
  expectCid: string | null,
): string {
  const expectPart = expectCid ? ` --expect ${expectCid}` : "";
  if (binding.kind === "fallback") {
    if (kind === "rm") {
      return `ipab binding fallback rm${expectPart}`;
    }
    return `ipab binding fallback set ${targetCid!}${expectPart}`;
  }
  if (kind === "rm") {
    return `ipab binding rm ${binding.schemaCid}${expectPart}`;
  }
  return `ipab binding set ${binding.schemaCid} ${targetCid!}${expectPart}`;
}

async function applyBindingPlanWithReceipt(params: {
  readonly client: WorkbenchClient;
  readonly stateDir: string;
  readonly receipt: SystemAppReceipt;
  readonly plan: readonly BindingPlanItem[];
  readonly executeStandard: boolean;
  readonly executeCleanup: boolean;
  readonly now: () => Date;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly outcomes: BindingApplyOutcome[];
  readonly receipt: SystemAppReceipt;
  readonly hasConflictsOrFailures: boolean;
}> {
  const {
    client,
    stateDir,
    plan,
    executeStandard,
    executeCleanup,
    now,
    signal,
  } = params;
  const opts = signal ? { signal } : {};
  const outcomes: BindingApplyOutcome[] = [];
  const transitions: SystemAppReceiptBindingEntry[] = [
    ...params.receipt.bindingTransitions,
  ];
  let currentReceipt = params.receipt;
  let hasConflictsOrFailures = false;

  for (let i = 0; i < plan.length; i += 1) {
    const item = plan[i]!;
    const shouldRun =
      item.action === "cleanup-added"
        ? executeCleanup
        : executeStandard && item.willApply;

    if (!shouldRun) {
      const outcome: ReceiptBindingOutcome =
        item.action === "unchanged" ? "unchanged" : "skipped";
      outcomes.push({
        binding: item.binding,
        route: item.route,
        action: item.action,
        outcome,
        applied: false,
        expectedAppCid: item.currentAppCid,
        observedAppCid: item.currentAppCid,
        ...(item.reason ? { reason: item.reason } : {}),
      });
      transitions[i] = {
        ...transitions[i]!,
        outcome,
        observedAfter: item.currentAppCid,
        provenNullToTarget: false,
      };
      continue;
    }

    try {
      if (item.action === "cleanup-added") {
        if (item.binding.kind === "schema") {
          await bindingRm(client, item.binding.schemaCid, {
            ...opts,
            ...(item.currentAppCid ? { expect: item.currentAppCid } : {}),
          });
        } else {
          await bindingFallbackRm(client, {
            ...opts,
            ...(item.currentAppCid ? { expect: item.currentAppCid } : {}),
          });
        }
        outcomes.push({
          binding: item.binding,
          route: item.route,
          action: item.action,
          outcome: "applied",
          applied: true,
          expectedAppCid: item.currentAppCid,
          observedAppCid: null,
        });
        transitions[i] = {
          ...transitions[i]!,
          outcome: "applied",
          observedAfter: null,
          provenNullToTarget: false,
        };
      } else {
        const targetCid = item.targetAppCid!;
        if (item.binding.kind === "schema") {
          await bindingSet(client, item.binding.schemaCid, targetCid, {
            ...opts,
            ...(item.currentAppCid
              ? { expect: item.currentAppCid }
              : { replace: false }),
          });
        } else {
          await bindingFallbackSet(client, targetCid, {
            ...opts,
            ...(item.currentAppCid
              ? { expect: item.currentAppCid }
              : { replace: false }),
          });
        }
        outcomes.push({
          binding: item.binding,
          route: item.route,
          action: item.action,
          outcome: "applied",
          applied: true,
          expectedAppCid: item.currentAppCid,
          observedAppCid: targetCid,
        });
        transitions[i] = {
          ...transitions[i]!,
          outcome: "applied",
          observedAfter: targetCid,
          provenNullToTarget:
            item.action === "create" && item.currentAppCid === null,
        };
      }
    } catch (err) {
      hasConflictsOrFailures = true;
      const isConflict = err instanceof HostError && err.code === "CONFLICT";
      const errMsg = err instanceof Error ? err.message : String(err);
      let observedAfter: string | null = item.currentAppCid;
      try {
        const reread = await readCurrentBindingsMap(client, signal);
        observedAfter = reread.get(bindingKey(item.binding)) ?? null;
      } catch {
        // Keep last known if reread also fails.
      }
      const outcome: ReceiptBindingOutcome = isConflict ? "conflict" : "failed";
      outcomes.push({
        binding: item.binding,
        route: item.route,
        action: item.action,
        outcome,
        applied: false,
        expectedAppCid: item.currentAppCid,
        observedAppCid: observedAfter,
        reason: errMsg,
      });
      transitions[i] = {
        ...transitions[i]!,
        outcome,
        observedAfter,
        provenNullToTarget: false,
        error: errMsg,
      };
    }

    // Persist incremental per-key receipt progress so partial outcomes survive crashes.
    currentReceipt = {
      ...currentReceipt,
      updatedAt: now().toISOString(),
      status: hasConflictsOrFailures ? "partial" : currentReceipt.status,
      bindingTransitions: [...transitions],
    };
    await writeSystemAppReceipt(stateDir, currentReceipt);
  }

  return { outcomes, receipt: currentReceipt, hasConflictsOrFailures };
}

async function evaluateTrustReadOnly(
  client: WorkbenchClient,
  appCid: string,
  signal?: AbortSignal,
): Promise<TrustVerdictSummary> {
  try {
    const verdict = await client.trustEvaluate(
      { appCid },
      signal ? { signal } : undefined,
    );
    return {
      status: "evaluated",
      trusted: verdict.trusted,
      verdict,
    };
  } catch (err) {
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function lookupRegisteredAppCid(
  client: WorkbenchClient,
  appName: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const detail = await appInspect(client, appName, signal ? { signal } : {});
    return detail.cid;
  } catch (err) {
    if (err instanceof HostError && err.code === "NOT_FOUND") {
      return null;
    }
    throw err;
  }
}

async function buildPostStateSummary(params: {
  readonly client: WorkbenchClient;
  readonly appName: string;
  readonly previousCid: string | null;
  readonly targetCid: string;
  readonly receiptId: string | null;
  readonly bindingsPlan: readonly BindingPlanItem[];
  readonly bindingsApplied: readonly BindingApplyOutcome[];
  readonly isDryOrCheck: boolean;
  readonly preReadBindingsMap?: ReadonlyMap<string, string>;
  readonly preReadObservedCid?: string | null;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly observedCid: string | null;
  readonly rereadStatus: "ok" | "unknown";
  readonly rereadError?: string;
  readonly effectiveRoutes: readonly EffectiveOpenRoute[];
  readonly previousTrust: TrustVerdictSummary | null;
  readonly targetTrust: TrustVerdictSummary | null;
  readonly trustByCid: Readonly<Record<string, TrustVerdictSummary>>;
  readonly nextCommands: readonly string[];
}> {
  const {
    client,
    appName,
    previousCid,
    targetCid,
    receiptId,
    bindingsPlan,
    bindingsApplied,
    isDryOrCheck,
    signal,
  } = params;

  let observedCid: string | null = params.preReadObservedCid ?? null;
  let bindingsMap: ReadonlyMap<string, string> =
    params.preReadBindingsMap ?? new Map();
  let rereadStatus: "ok" | "unknown" = "ok";
  let rereadError: string | undefined;

  if (!isDryOrCheck) {
    try {
      observedCid = await lookupRegisteredAppCid(client, appName, signal);
      bindingsMap = await readCurrentBindingsMap(client, signal);
    } catch (err) {
      rereadStatus = "unknown";
      rereadError = err instanceof Error ? err.message : String(err);
    }
  }

  const fallbackCid = bindingsMap.get("fallback") ?? null;
  const routeKeys = new Set<string>();
  for (const p of bindingsPlan) routeKeys.add(bindingKey(p.binding));
  for (const [k, v] of bindingsMap.entries()) {
    if (
      v === targetCid ||
      (previousCid !== null && v === previousCid) ||
      (observedCid !== null && v === observedCid)
    ) {
      routeKeys.add(k);
    }
  }

  const effectiveRoutes: EffectiveOpenRoute[] = [];
  if (rereadStatus === "ok") {
    for (const key of [...routeKeys].sort()) {
      const binding = bindingFromKey(key);
      const route = formatRouteKey(binding);
      if (binding.kind === "fallback") {
        const effectiveAppCid = fallbackCid;
        const matchesRegistered =
          observedCid !== null && effectiveAppCid === observedCid;
        const note =
          observedCid !== null && effectiveAppCid !== observedCid
            ? `Registered ${observedCid}, but fallback currently routes to ${effectiveAppCid ?? "unbound"}.`
            : undefined;
        effectiveRoutes.push({
          binding,
          route,
          exactAppCid: fallbackCid,
          fallbackAppCid: fallbackCid,
          effectiveAppCid,
          effectiveVia: fallbackCid ? "fallback" : "none",
          matchesRegistered,
          ...(note ? { note } : {}),
        });
      } else {
        const exactAppCid = bindingsMap.get(key) ?? null;
        const effectiveAppCid = exactAppCid ?? fallbackCid;
        const effectiveVia: "exact" | "fallback" | "none" = exactAppCid
          ? "exact"
          : fallbackCid
            ? "fallback"
            : "none";
        const matchesRegistered =
          observedCid !== null && effectiveAppCid === observedCid;
        const note =
          observedCid !== null && effectiveAppCid !== observedCid
            ? `Registered ${observedCid}, but open for ${route} currently routes to ${effectiveAppCid ?? "unbound"} (${effectiveVia}).`
            : undefined;
        effectiveRoutes.push({
          binding,
          route,
          exactAppCid,
          fallbackAppCid: fallbackCid,
          effectiveAppCid,
          effectiveVia,
          matchesRegistered,
          ...(note ? { note } : {}),
        });
      }
    }
  }

  // Evaluate Trust independently for previousCid (A), targetCid (B), and any other observed route CID.
  const cidsToEvaluate = new Set<string>([targetCid]);
  if (previousCid) cidsToEvaluate.add(previousCid);
  if (observedCid) cidsToEvaluate.add(observedCid);
  for (const r of effectiveRoutes) {
    if (r.effectiveAppCid) cidsToEvaluate.add(r.effectiveAppCid);
  }

  const trustByCid: Record<string, TrustVerdictSummary> = {};
  for (const cid of [...cidsToEvaluate].sort()) {
    trustByCid[cid] = await evaluateTrustReadOnly(client, cid, signal);
  }
  const previousTrust = previousCid ? (trustByCid[previousCid] ?? null) : null;
  const targetTrust = trustByCid[targetCid] ?? null;

  // Build concrete executable next commands.
  const nextCommands: string[] = [];
  const seenCommands = new Set<string>();
  const pushCmd = (cmd: string): void => {
    if (!seenCommands.has(cmd)) {
      seenCommands.add(cmd);
      nextCommands.push(cmd);
    }
  };

  if (isDryOrCheck) {
    for (const item of bindingsPlan) {
      if (item.action === "unchanged") continue;
      if (item.action === "cleanup-added") {
        pushCmd(
          buildBindingCommand(item.binding, "rm", null, item.currentAppCid),
        );
      } else if (item.targetAppCid) {
        pushCmd(
          buildBindingCommand(
            item.binding,
            "set",
            item.targetAppCid,
            item.currentAppCid,
          ),
        );
      }
    }
  } else {
    for (const outcome of bindingsApplied) {
      if (outcome.applied || outcome.action === "unchanged") continue;
      const liveCid =
        rereadStatus === "ok"
          ? (bindingsMap.get(bindingKey(outcome.binding)) ?? null)
          : outcome.observedAppCid;
      if (outcome.action === "cleanup-added") {
        if (liveCid !== null) {
          pushCmd(buildBindingCommand(outcome.binding, "rm", null, liveCid));
        }
      } else if (outcome.action === "ambiguous-receipt") {
        if (liveCid !== null) {
          pushCmd(
            buildBindingCommand(outcome.binding, "set", targetCid, liveCid),
          );
          pushCmd(buildBindingCommand(outcome.binding, "rm", null, liveCid));
        }
      } else if (liveCid !== targetCid) {
        pushCmd(
          buildBindingCommand(outcome.binding, "set", targetCid, liveCid),
        );
      }
    }

    if (receiptId && previousCid !== null) {
      pushCmd(`ipab app rollback ${appName} --receipt ${receiptId}`);
    }
  }

  for (const cid of [...cidsToEvaluate].sort()) {
    const verdict = trustByCid[cid];
    if (verdict?.status === "evaluated" && verdict.trusted === false) {
      pushCmd(`ipab trust approve ${cid}`);
    }
  }

  return {
    observedCid,
    rereadStatus,
    ...(rereadError ? { rereadError } : {}),
    effectiveRoutes,
    previousTrust,
    targetTrust,
    trustByCid,
    nextCommands,
  };
}

// ── Public Lifecycle Operations ──

export async function installSystemApps(
  client: WorkbenchClient,
  stateDir: string,
  options: InstallUpgradeOptions,
  deps: SystemAppLifecycleDeps = {},
): Promise<SystemAppOperationResult> {
  return runInstallOrUpgrade("install", client, stateDir, options, deps);
}

export async function upgradeSystemApps(
  client: WorkbenchClient,
  stateDir: string,
  options: InstallUpgradeOptions,
  deps: SystemAppLifecycleDeps = {},
): Promise<SystemAppOperationResult> {
  return runInstallOrUpgrade("upgrade", client, stateDir, options, deps);
}

interface PreflightAppPlan {
  readonly appName: string;
  readonly entry: ReleaseManifestEntry;
  readonly compatibility: CompatibilityResult;
  readonly existingCid: string | null;
  readonly installedVersion: string | null;
  readonly installedManifest: SystemAppManifest | null;
  readonly latestReceipt: SystemAppReceipt | null;
  readonly alreadyAtTarget: boolean;
}

interface PreflightVerifiedArtifact {
  readonly carBytes: Uint8Array;
  readonly verified: VerifiedSystemAppCar;
}

async function runInstallOrUpgrade(
  operation: "install" | "upgrade",
  client: WorkbenchClient,
  stateDir: string,
  options: InstallUpgradeOptions,
  deps: SystemAppLifecycleDeps,
): Promise<SystemAppOperationResult> {
  if (options.applyBindings && options.noBindings) {
    syntax("Cannot pass both --apply-bindings and --no-bindings.");
  }
  const hasNames = Boolean(options.names && options.names.length > 0);
  if (hasNames && options.all) {
    syntax("Cannot pass both app name(s) and --all.");
  }
  if (!hasNames && !options.all) {
    syntax(`Specify an app name or --all for "ipab app ${operation}".`);
  }
  if (options.all && options.version) {
    syntax("Cannot combine --all with --version.");
  }
  if (options.check && operation !== "upgrade") {
    syntax('--check is only supported on "ipab app upgrade".');
  }

  const hostStatus = await client.hostStatus(
    options.signal ? { signal: options.signal } : undefined,
  );
  const workbenchScope = deriveWorkbenchScope(hostStatus);
  const hostTarget = extractHostCompatibilityTarget(hostStatus);
  const loaded = await loadReleaseManifest(
    {
      ...(options.manifestUrl ? { manifestUrl: options.manifestUrl } : {}),
      ...(options.manifestFile ? { manifestFile: options.manifestFile } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    deps,
  );

  let targetNames: string[];
  if (options.all) {
    if (operation === "install") {
      targetNames = Object.keys(loaded.manifest.apps).sort();
    } else {
      const installed = await appList(
        client,
        options.signal ? { signal: options.signal } : {},
      );
      targetNames = installed
        .map((a) => a.name)
        .filter((name) =>
          Object.prototype.hasOwnProperty.call(loaded.manifest.apps, name),
        )
        .sort();
      if (targetNames.length === 0) {
        return {
          kind: "system-app-lifecycle",
          operation,
          dryRun: Boolean(options.dryRun),
          checkOnly: Boolean(options.check),
          manifestSource: loaded.source,
          items: [],
        };
      }
    }
  } else {
    targetNames = [...options.names!];
  }

  const checkOnly = Boolean(options.check);
  const dryRun = Boolean(options.dryRun);
  const isReadOnly = checkOnly || dryRun;

  // ── Phase 1: Full-batch static preflight (zero CAR downloads, zero writes) ──
  const preflightPlans: PreflightAppPlan[] = [];
  const batchRouteOwners = new Map<
    string,
    { readonly appName: string; readonly cid: string }
  >();

  for (const appName of targetNames) {
    const entries = loaded.manifest.apps[appName];
    if (!entries) {
      throw new HostError(
        `System app "${appName}" is not present in release-manifest.json.`,
      );
    }

    const { entry, compatibility } = selectReleaseManifestEntry(
      appName,
      entries,
      hostTarget,
      options.version,
    );

    const existingCid = await lookupRegisteredAppCid(
      client,
      appName,
      options.signal,
    );
    const latestReceipt = await readLatestSystemAppReceipt(
      stateDir,
      workbenchScope,
      appName,
    );

    if (operation === "upgrade" && existingCid === null) {
      throw new HostError(
        `System app "${appName}" is not installed. Run "ipab app install ${appName}" first.`,
      );
    }
    if (
      operation === "install" &&
      existingCid !== null &&
      existingCid !== entry.cid
    ) {
      throw new HostError(
        `App "${appName}" is already registered with a different CID (${existingCid}). Run "ipab app upgrade ${appName}" instead.`,
      );
    }

    let installedManifest: SystemAppManifest | null = null;
    let installedVersion: string | null = null;
    if (existingCid !== null) {
      installedManifest = await readInstalledSystemAppManifest(
        client,
        existingCid,
        options.signal,
      );
      if (installedManifest) {
        installedVersion = installedManifest.version;
      } else if (latestReceipt?.to.cid === existingCid) {
        installedVersion = latestReceipt.to.version;
      } else if (latestReceipt?.from.cid === existingCid) {
        installedVersion = latestReceipt.from.version;
      }
    }

    // WI #117: Prevent downgrade and same-version different-CID substitution on upgrade.
    if (
      operation === "upgrade" &&
      existingCid !== null &&
      installedVersion !== null
    ) {
      const cmp = compareSemver(entry.version, installedVersion);
      if (cmp < 0) {
        throw new HostError(
          `Refusing to downgrade "${appName}" from installed ${installedVersion} (${existingCid}) to ${entry.version} (${entry.cid}). Use "ipab app rollback ${appName} --receipt <id>" to restore a previous version.`,
        );
      }
      if (cmp === 0 && entry.cid !== existingCid) {
        throw new HostError(
          `Refusing same-version substitution for "${appName}@${entry.version}": installed CID (${existingCid}) differs from manifest CID (${entry.cid}).`,
        );
      }
    }

    // WI #116: Check cross-app recommended binding conflicts across the whole batch.
    if (!options.noBindings) {
      for (const b of entry.bindings) {
        const key = bindingKey(b);
        const prior = batchRouteOwners.get(key);
        if (prior && prior.appName !== appName && prior.cid !== entry.cid) {
          throw new HostError(
            `Batch route conflict on ${formatRouteKey(b)}: both "${prior.appName}" (${prior.cid}) and "${appName}" (${entry.cid}) claim this route.`,
          );
        }
        batchRouteOwners.set(key, { appName, cid: entry.cid });
      }
    }

    preflightPlans.push({
      appName,
      entry,
      compatibility,
      existingCid,
      installedVersion,
      installedManifest,
      latestReceipt,
      alreadyAtTarget: existingCid === entry.cid,
    });
  }

  // Read-only --check or --dry-run exits before any CAR download, temp file, or Host write.
  if (isReadOnly) {
    const currentBindingsMap = await readCurrentBindingsMap(
      client,
      options.signal,
    );
    const items: SystemAppOperationItemResult[] = [];
    for (const plan of preflightPlans) {
      const bindingsPlan = planBindingChanges({
        operation,
        targetBindings: plan.entry.bindings,
        currentBindingsMap,
        previousAppCid: plan.existingCid,
        targetAppCid: plan.entry.cid,
        noBindings: Boolean(options.noBindings),
        forceBindings: Boolean(options.forceBindings),
      });
      const post = await buildPostStateSummary({
        client,
        appName: plan.appName,
        previousCid: plan.existingCid,
        targetCid: plan.entry.cid,
        receiptId: null,
        bindingsPlan,
        bindingsApplied: [],
        isDryOrCheck: true,
        preReadBindingsMap: currentBindingsMap,
        preReadObservedCid: plan.existingCid,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      items.push({
        name: plan.appName,
        operation,
        status: checkOnly ? "check" : "dry-run",
        workbenchScope,
        receiptId: null,
        receiptPath: null,
        previousVersion: plan.installedVersion,
        previousCid: plan.existingCid,
        previousSha256:
          plan.latestReceipt?.to.cid === plan.existingCid
            ? plan.latestReceipt.to.sha256
            : null,
        targetVersion: plan.entry.version,
        targetCid: plan.entry.cid,
        observedCid: post.observedCid,
        sha256: plan.entry.sha256,
        compatibility: plan.compatibility,
        rereadStatus: post.rereadStatus,
        ...(post.rereadError ? { rereadError: post.rereadError } : {}),
        bindingsPlan,
        bindingsApplied: [],
        effectiveRoutes: post.effectiveRoutes,
        trust: post.targetTrust,
        previousTrust: post.previousTrust,
        targetTrust: post.targetTrust,
        trustByCid: post.trustByCid,
        nextCommands: post.nextCommands,
      });
    }
    return {
      kind: "system-app-lifecycle",
      operation,
      dryRun,
      checkOnly,
      manifestSource: loaded.source,
      items,
    };
  }

  // ── Phase 2: Download & verify ALL needed CARs in one isolated temp dir before ANY Host write ──
  const verifiedArtifacts = new Map<string, PreflightVerifiedArtifact>();
  const needsDownload = preflightPlans.filter((p) => !p.alreadyAtTarget);
  if (needsDownload.length > 0) {
    const tempDir = await mkdtemp(join(tmpdir(), "ipab-sysapp-preflight-"));
    try {
      for (const plan of needsDownload) {
        const carBytes = await fetchStrictHttpsBytes(plan.entry.url, {
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          allowedHosts: loaded.isOfficial
            ? OFFICIAL_REDIRECT_ALLOWED_HOSTS
            : null,
          timeoutMs: deps.carTimeoutMs ?? DEFAULT_CAR_TIMEOUT_MS,
          maxBytes: deps.maxCarBytes ?? MAX_CAR_BYTES,
          label: `CAR for ${plan.appName}@${plan.entry.version}`,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const stagedPath = join(tempDir, `${plan.appName}.car`);
        await writeFile(stagedPath, carBytes, { mode: 0o600 });
        const stagedBytes = await readFile(stagedPath);
        const verified = await verifySystemAppCarBytes(
          plan.appName,
          stagedBytes,
          {
            cid: plan.entry.cid,
            sha256: plan.entry.sha256,
            releaseEntry: plan.entry,
          },
          options.signal,
        );
        verifiedArtifacts.set(plan.appName, {
          carBytes: stagedBytes,
          verified,
        });
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  // Also check interactive/non-interactive binding confirmation up front for the whole batch
  // before mutating any Host state.
  const initialBindingsMap = await readCurrentBindingsMap(
    client,
    options.signal,
  );
  const perAppBindingDecisions = new Map<
    string,
    {
      readonly plan: BindingPlanItem[];
      readonly executeStandard: boolean;
      readonly executeCleanup: boolean;
    }
  >();
  for (const plan of preflightPlans) {
    const bindingsPlan = planBindingChanges({
      operation,
      targetBindings: plan.entry.bindings,
      currentBindingsMap: initialBindingsMap,
      previousAppCid: plan.existingCid,
      targetAppCid: plan.entry.cid,
      noBindings: Boolean(options.noBindings),
      forceBindings: Boolean(options.forceBindings),
    });
    const decisions = await resolveBindingExecutionDecisions(
      plan.appName,
      bindingsPlan,
      options,
      deps,
    );
    perAppBindingDecisions.set(plan.appName, {
      plan: bindingsPlan,
      executeStandard: decisions.executeStandard,
      executeCleanup: decisions.executeCleanup,
    });
  }

  // ── Phase 3: Commit per-app with durable intent receipts & old CAR retention ──
  const items: SystemAppOperationItemResult[] = [];
  const now = deps.now ?? (() => new Date());

  for (const plan of preflightPlans) {
    // WI #120: Execute strictly the confirmed binding plan with its original
    // CAS expectations; never replan from unconfirmed live binding state.
    const decisions = perAppBindingDecisions.get(plan.appName)!;
    const bindingsPlan = decisions.plan;

    const hasActionableBindings =
      decisions.executeStandard &&
      bindingsPlan.some((b) => b.willApply && b.action !== "cleanup-added");

    if (plan.alreadyAtTarget && !hasActionableBindings) {
      const post = await buildPostStateSummary({
        client,
        appName: plan.appName,
        previousCid: plan.existingCid,
        targetCid: plan.entry.cid,
        receiptId: plan.latestReceipt?.receiptId ?? null,
        bindingsPlan,
        bindingsApplied: bindingsPlan.map((b) => ({
          binding: b.binding,
          route: b.route,
          action: b.action,
          outcome: b.action === "unchanged" ? "unchanged" : "skipped",
          applied: false,
          expectedAppCid: b.currentAppCid,
          observedAppCid: b.currentAppCid,
          ...(b.reason ? { reason: b.reason } : {}),
        })),
        isDryOrCheck: false,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      items.push({
        name: plan.appName,
        operation,
        status: "up-to-date",
        workbenchScope,
        receiptId: plan.latestReceipt?.receiptId ?? null,
        receiptPath: plan.latestReceipt
          ? systemAppReceiptPath(stateDir, plan.latestReceipt.receiptId)
          : null,
        previousVersion: plan.installedVersion,
        previousCid: plan.existingCid,
        previousSha256:
          plan.latestReceipt?.to.cid === plan.existingCid
            ? plan.latestReceipt.to.sha256
            : null,
        targetVersion: plan.entry.version,
        targetCid: plan.entry.cid,
        observedCid: post.observedCid,
        sha256: plan.entry.sha256,
        compatibility: plan.compatibility,
        rereadStatus: post.rereadStatus,
        ...(post.rereadError ? { rereadError: post.rereadError } : {}),
        bindingsPlan,
        bindingsApplied: [],
        effectiveRoutes: post.effectiveRoutes,
        trust: post.targetTrust,
        previousTrust: post.previousTrust,
        targetTrust: post.targetTrust,
        trustByCid: post.trustByCid,
        nextCommands: post.nextCommands,
      });
      continue;
    }

    // Retain old CAR locally BEFORE any Host write when upgrading from an existing CID.
    let fromSnapshot: SystemAppVersionSnapshot = {
      cid: plan.existingCid,
      version: plan.installedVersion,
      sha256: null,
      carPath: null,
      manifest: plan.installedManifest,
    };
    if (plan.existingCid !== null) {
      const retainedOld = await retainPreviousCarLocally({
        client,
        stateDir,
        appName: plan.appName,
        previousCid: plan.existingCid,
        latestReceipt: plan.latestReceipt,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      fromSnapshot = {
        cid: plan.existingCid,
        version: retainedOld.manifest?.version ?? plan.installedVersion ?? null,
        sha256: retainedOld.sha256,
        carPath: retainedOld.carPath,
        manifest: retainedOld.manifest ?? plan.installedManifest,
      };
    }

    // Retain new CAR locally before Host writes.
    const verifiedArtifact = verifiedArtifacts.get(plan.appName);
    let toCarPath: string | null =
      plan.latestReceipt?.to.cid === plan.entry.cid
        ? plan.latestReceipt.to.carPath
        : null;
    if (verifiedArtifact) {
      toCarPath = await saveRetainedCar(
        stateDir,
        plan.entry.sha256,
        verifiedArtifact.carBytes,
      );
    }

    const beforeHead = await readHeadCid(client, options.signal);
    const receiptId = generateReceiptId();
    const createdAt = now().toISOString();
    let receipt: SystemAppReceipt = {
      format: 3,
      receiptId,
      operation,
      status: "intent",
      workbenchScope,
      name: plan.appName,
      createdAt,
      updatedAt: createdAt,
      manifestSource: loaded.source,
      from: fromSnapshot,
      to: {
        cid: plan.entry.cid,
        version: plan.entry.version,
        sha256: plan.entry.sha256,
        carPath: toCarPath,
        manifest: verifiedArtifact?.verified.systemAppManifest ?? null,
      },
      beforeHead,
      afterRegistrationHead: null,
      afterHead: null,
      registrationOutcome: plan.alreadyAtTarget ? "unchanged" : "pending",
      bindingsPolicy: decisions.executeStandard ? "applied" : "skipped",
      bindingTransitions: bindingsPlan.map((b) => ({
        binding: b.binding,
        route: b.route,
        before: b.currentAppCid,
        expected: b.currentAppCid,
        target: b.targetAppCid,
        action: b.action,
        outcome: "pending",
        observedAfter: b.currentAppCid,
        provenNullToTarget: false,
      })),
    };

    // Persist durable intent receipt BEFORE any Host write.
    const receiptPath = await writeSystemAppReceipt(stateDir, receipt);

    if (!plan.alreadyAtTarget && verifiedArtifact) {
      await uploadCarWithProbe(
        client,
        verifiedArtifact.verified.rootCid,
        verifiedArtifact.verified.blocks,
        options.signal ? { signal: options.signal } : {},
      );
      try {
        await appSet(
          client,
          plan.appName,
          verifiedArtifact.verified.rootCid.toString(),
          {
            ...(options.signal ? { signal: options.signal } : {}),
            ...(plan.existingCid
              ? { expect: plan.existingCid }
              : { replace: false }),
          },
        );
      } catch (err) {
        const isConflict = err instanceof HostError && err.code === "CONFLICT";
        receipt = {
          ...receipt,
          status: "failed",
          updatedAt: now().toISOString(),
          registrationOutcome: isConflict ? "conflict" : "failed",
          afterHead: await readHeadCid(client, options.signal),
        };
        await writeSystemAppReceipt(stateDir, receipt);
        throw err;
      }

      receipt = {
        ...receipt,
        updatedAt: now().toISOString(),
        registrationOutcome: "applied",
        afterRegistrationHead: await readHeadCid(client, options.signal),
      };
      await writeSystemAppReceipt(stateDir, receipt);
    }

    const applied = await applyBindingPlanWithReceipt({
      client,
      stateDir,
      receipt,
      plan: bindingsPlan,
      executeStandard: decisions.executeStandard,
      executeCleanup: decisions.executeCleanup,
      now,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const afterHead = await readHeadCid(client, options.signal);
    const finalStatus: SystemAppReceipt["status"] =
      applied.hasConflictsOrFailures ? "partial" : "completed";
    const bindingsPolicy: SystemAppReceipt["bindingsPolicy"] =
      applied.hasConflictsOrFailures
        ? "partial"
        : decisions.executeStandard
          ? "applied"
          : "skipped";

    receipt = {
      ...applied.receipt,
      status: finalStatus,
      updatedAt: now().toISOString(),
      afterHead,
      bindingsPolicy,
    };
    await writeSystemAppReceipt(stateDir, receipt);

    const post = await buildPostStateSummary({
      client,
      appName: plan.appName,
      previousCid: plan.existingCid,
      targetCid: plan.entry.cid,
      receiptId,
      bindingsPlan,
      bindingsApplied: applied.outcomes,
      isDryOrCheck: false,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    items.push({
      name: plan.appName,
      operation,
      status: applied.hasConflictsOrFailures ? "partial" : "applied",
      workbenchScope,
      receiptId,
      receiptPath,
      previousVersion: fromSnapshot.version,
      previousCid: fromSnapshot.cid,
      previousSha256: fromSnapshot.sha256,
      targetVersion: plan.entry.version,
      targetCid: plan.entry.cid,
      observedCid: post.observedCid,
      sha256: plan.entry.sha256,
      compatibility: plan.compatibility,
      rereadStatus: post.rereadStatus,
      ...(post.rereadError ? { rereadError: post.rereadError } : {}),
      bindingsPlan,
      bindingsApplied: applied.outcomes,
      effectiveRoutes: post.effectiveRoutes,
      trust: post.targetTrust,
      previousTrust: post.previousTrust,
      targetTrust: post.targetTrust,
      trustByCid: post.trustByCid,
      nextCommands: post.nextCommands,
    });
  }

  return {
    kind: "system-app-lifecycle",
    operation,
    dryRun: false,
    checkOnly: false,
    manifestSource: loaded.source,
    items,
  };
}

export async function rollbackSystemApp(
  client: WorkbenchClient,
  stateDir: string,
  options: RollbackOptions,
  deps: SystemAppLifecycleDeps = {},
): Promise<SystemAppOperationResult> {
  if (options.applyBindings && options.noBindings) {
    syntax("Cannot pass both --apply-bindings and --no-bindings.");
  }
  if (options.cleanupAddedBindings && options.keepAddedBindings) {
    syntax(
      "Cannot pass both --cleanup-added-bindings and --keep-added-bindings.",
    );
  }
  if (!options.receipt) {
    syntax(
      `Rollback requires --receipt <id> (e.g. "ipab app rollback ${options.name} --receipt rcpt_...").`,
    );
  }

  const hostStatus = await client.hostStatus(
    options.signal ? { signal: options.signal } : undefined,
  );
  const workbenchScope = deriveWorkbenchScope(hostStatus);
  const hostTarget = extractHostCompatibilityTarget(hostStatus);

  const sourceReceipt = await readSystemAppReceiptById(
    stateDir,
    options.receipt,
  );
  if (!sourceReceipt) {
    throw new HostError(
      `System-app receipt "${options.receipt}" was not found locally.`,
      1,
      "NOT_FOUND",
    );
  }
  if (sourceReceipt.workbenchScope !== workbenchScope) {
    throw new HostError(
      `Receipt "${options.receipt}" belongs to a different device or workbench state: "${sourceReceipt.workbenchScope}", not current scope "${workbenchScope}".`,
    );
  }
  if (sourceReceipt.name !== options.name) {
    throw new HostError(
      `Receipt "${options.receipt}" belongs to app "${sourceReceipt.name}", not "${options.name}".`,
    );
  }
  if (sourceReceipt.from.cid === null) {
    throw new HostError(
      `Receipt "${options.receipt}" recorded an initial install with no previous version to roll back to.`,
    );
  }

  const recordedFromB = sourceReceipt.to.cid;
  const targetA = sourceReceipt.from;
  const targetACid = targetA.cid!;

  // WI #114: Verify current Host registration equals recorded B; NEVER use observed C as CAS.
  const observedCid = await lookupRegisteredAppCid(
    client,
    options.name,
    options.signal,
  );
  if (observedCid !== recordedFromB) {
    throw new HostError(
      `Rollback CAS precondition failed for "${options.name}": receipt "${options.receipt}" expects current CID ${recordedFromB}, but Host currently has ${observedCid ?? "not registered"}. Refusing to overwrite unexpected state.`,
      3,
      "CONFLICT",
    );
  }

  // WI #114: Verify target A is recoverable (retained local CAR or Host store) BEFORE any write.
  let verifiedLocalCar: VerifiedSystemAppCar | null = null;
  let targetAManifest: SystemAppManifest | null = targetA.manifest;
  let targetASha256: string = targetA.sha256 ?? "";

  if (targetA.carPath !== null) {
    try {
      const carBytes = await readFile(targetA.carPath);
      verifiedLocalCar = await verifySystemAppCarBytes(
        options.name,
        carBytes,
        {
          cid: targetACid,
          ...(targetA.sha256 ? { sha256: targetA.sha256 } : {}),
        },
        options.signal,
      );
      targetAManifest = verifiedLocalCar.systemAppManifest;
      targetASha256 = verifiedLocalCar.sha256;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }

  if (!verifiedLocalCar) {
    const probe = await client.content.probe(
      { cids: [targetACid] },
      options.signal ? { signal: options.signal } : undefined,
    );
    if (probe.states[0] !== "complete") {
      throw new HostError(
        `Cannot roll back "${options.name}" to ${targetA.version ?? targetACid} (${targetACid}): retained CAR is missing and CID is not present in Host content store.`,
      );
    }
    if (!targetAManifest) {
      targetAManifest = await readInstalledSystemAppManifest(
        client,
        targetACid,
        options.signal,
      );
    }
  }

  // WI #114: Verify target A compatibility against current Host BEFORE any writes.
  let compatibility: CompatibilityResult = { compatible: true, reasons: [] };
  if (targetAManifest) {
    compatibility = evaluateSystemAppCompatibility(targetAManifest, hostTarget);
    if (!compatibility.compatible) {
      throw new HostError(
        `Rollback target "${options.name}@${targetAManifest.version}" (${targetACid}) is incompatible with current Host: ${compatibility.reasons.join("; ")}.`,
      );
    }
  }

  const currentBindingsMap = await readCurrentBindingsMap(
    client,
    options.signal,
  );
  const bindingsPlan = planBindingChanges({
    operation: "rollback",
    targetBindings: targetAManifest?.bindings ?? [],
    currentBindingsMap,
    previousAppCid: recordedFromB,
    targetAppCid: targetACid,
    noBindings: Boolean(options.noBindings),
    forceBindings: false,
    rollbackSourceReceipt: sourceReceipt,
    cleanupAddedBindings: Boolean(options.cleanupAddedBindings),
    keepAddedBindings: Boolean(options.keepAddedBindings),
  });

  const targetVersion =
    targetAManifest?.version ?? targetA.version ?? "unknown";

  if (options.dryRun) {
    const post = await buildPostStateSummary({
      client,
      appName: options.name,
      previousCid: recordedFromB,
      targetCid: targetACid,
      receiptId: null,
      bindingsPlan,
      bindingsApplied: [],
      isDryOrCheck: true,
      preReadBindingsMap: currentBindingsMap,
      preReadObservedCid: observedCid,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return {
      kind: "system-app-lifecycle",
      operation: "rollback",
      dryRun: true,
      checkOnly: false,
      manifestSource: null,
      items: [
        {
          name: options.name,
          operation: "rollback",
          status: "dry-run",
          workbenchScope,
          receiptId: null,
          receiptPath: systemAppReceiptPath(stateDir, sourceReceipt.receiptId),
          previousVersion: sourceReceipt.to.version,
          previousCid: recordedFromB,
          previousSha256: sourceReceipt.to.sha256,
          targetVersion,
          targetCid: targetACid,
          observedCid: post.observedCid,
          sha256: targetASha256,
          compatibility,
          rereadStatus: post.rereadStatus,
          ...(post.rereadError ? { rereadError: post.rereadError } : {}),
          bindingsPlan,
          bindingsApplied: [],
          effectiveRoutes: post.effectiveRoutes,
          trust: post.targetTrust,
          previousTrust: post.previousTrust,
          targetTrust: post.targetTrust,
          trustByCid: post.trustByCid,
          nextCommands: post.nextCommands,
        },
      ],
    };
  }

  const decisions = await resolveBindingExecutionDecisions(
    options.name,
    bindingsPlan,
    options,
    deps,
  );

  // Retain current B CAR locally before writing rollback intent.
  const retainedB = await retainPreviousCarLocally({
    client,
    stateDir,
    appName: options.name,
    previousCid: recordedFromB,
    latestReceipt: sourceReceipt,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const now = deps.now ?? (() => new Date());
  const beforeHead = await readHeadCid(client, options.signal);
  const newReceiptId = generateReceiptId();
  const createdAt = now().toISOString();
  let rollbackReceipt: SystemAppReceipt = {
    format: 3,
    receiptId: newReceiptId,
    operation: "rollback",
    status: "intent",
    workbenchScope,
    name: options.name,
    createdAt,
    updatedAt: createdAt,
    manifestSource: null,
    from: {
      cid: recordedFromB,
      version: sourceReceipt.to.version ?? retainedB.manifest?.version ?? null,
      sha256: retainedB.sha256,
      carPath: retainedB.carPath,
      manifest: sourceReceipt.to.manifest ?? retainedB.manifest,
    },
    to: {
      cid: targetACid,
      version: targetVersion,
      sha256: targetASha256 || null,
      carPath: targetA.carPath,
      manifest: targetAManifest,
    },
    beforeHead,
    afterRegistrationHead: null,
    afterHead: null,
    registrationOutcome: "pending",
    bindingsPolicy: decisions.executeStandard ? "applied" : "skipped",
    bindingTransitions: bindingsPlan.map((b) => ({
      binding: b.binding,
      route: b.route,
      before: b.currentAppCid,
      expected: b.currentAppCid,
      target: b.targetAppCid,
      action: b.action,
      outcome: "pending",
      observedAfter: b.currentAppCid,
      provenNullToTarget: false,
    })),
    rollbackOfReceiptId: sourceReceipt.receiptId,
  };

  // Persist durable rollback intent BEFORE any Host write.
  const receiptPath = await writeSystemAppReceipt(stateDir, rollbackReceipt);

  if (verifiedLocalCar) {
    await uploadCarWithProbe(
      client,
      verifiedLocalCar.rootCid,
      verifiedLocalCar.blocks,
      options.signal ? { signal: options.signal } : {},
    );
  }

  // Always pass recorded B as CAS `expect`, NEVER an observed third-party CID.
  try {
    await appSet(client, options.name, targetACid, {
      ...(options.signal ? { signal: options.signal } : {}),
      expect: recordedFromB,
    });
  } catch (err) {
    const isConflict = err instanceof HostError && err.code === "CONFLICT";
    rollbackReceipt = {
      ...rollbackReceipt,
      status: "failed",
      updatedAt: now().toISOString(),
      registrationOutcome: isConflict ? "conflict" : "failed",
      afterHead: await readHeadCid(client, options.signal),
    };
    await writeSystemAppReceipt(stateDir, rollbackReceipt);
    throw err;
  }

  rollbackReceipt = {
    ...rollbackReceipt,
    updatedAt: now().toISOString(),
    registrationOutcome: "applied",
    afterRegistrationHead: await readHeadCid(client, options.signal),
  };
  await writeSystemAppReceipt(stateDir, rollbackReceipt);

  const applied = await applyBindingPlanWithReceipt({
    client,
    stateDir,
    receipt: rollbackReceipt,
    plan: bindingsPlan,
    executeStandard: decisions.executeStandard,
    executeCleanup: decisions.executeCleanup,
    now,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const afterHead = await readHeadCid(client, options.signal);
  rollbackReceipt = {
    ...applied.receipt,
    status: applied.hasConflictsOrFailures ? "partial" : "completed",
    updatedAt: now().toISOString(),
    afterHead,
    bindingsPolicy: applied.hasConflictsOrFailures
      ? "partial"
      : decisions.executeStandard
        ? "applied"
        : "skipped",
  };
  await writeSystemAppReceipt(stateDir, rollbackReceipt);

  const post = await buildPostStateSummary({
    client,
    appName: options.name,
    previousCid: recordedFromB,
    targetCid: targetACid,
    receiptId: newReceiptId,
    bindingsPlan,
    bindingsApplied: applied.outcomes,
    isDryOrCheck: false,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  return {
    kind: "system-app-lifecycle",
    operation: "rollback",
    dryRun: false,
    checkOnly: false,
    manifestSource: null,
    items: [
      {
        name: options.name,
        operation: "rollback",
        status: applied.hasConflictsOrFailures ? "partial" : "applied",
        workbenchScope,
        receiptId: newReceiptId,
        receiptPath,
        previousVersion: sourceReceipt.to.version,
        previousCid: recordedFromB,
        previousSha256: retainedB.sha256,
        targetVersion,
        targetCid: targetACid,
        observedCid: post.observedCid,
        sha256: targetASha256,
        compatibility,
        rereadStatus: post.rereadStatus,
        ...(post.rereadError ? { rereadError: post.rereadError } : {}),
        bindingsPlan,
        bindingsApplied: applied.outcomes,
        effectiveRoutes: post.effectiveRoutes,
        trust: post.targetTrust,
        previousTrust: post.previousTrust,
        targetTrust: post.targetTrust,
        trustByCid: post.trustByCid,
        nextCommands: post.nextCommands,
      },
    ],
  };
}
