import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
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
  uploadCarWithProbe,
} from "./kernel-content.js";
import {
  DEFAULT_RELEASE_MANIFEST_URL,
  OFFICIAL_REDIRECT_ALLOWED_HOSTS,
  parseReleaseManifestJson,
  parseSystemAppManifestJson,
  selectReleaseManifestEntry,
  systemAppManifestMatchesReleaseEntry,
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
const MAX_RECEIPT_HISTORY = 20;

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface SystemAppReceiptEntry {
  readonly version: string;
  readonly cid: string;
  readonly sha256: string;
  readonly carPath: string;
  readonly installedAt: string;
  readonly manifestSource: string;
  readonly bindings: readonly SystemAppBinding[];
}

export interface SystemAppReceipt {
  readonly format: 1;
  readonly name: string;
  readonly current: SystemAppReceiptEntry;
  readonly history: readonly SystemAppReceiptEntry[];
}

export type BindingPlanAction =
  | "create"
  | "update-same-app"
  | "conflict-other-app"
  | "unchanged"
  | "remove-owned";

export interface BindingPlanItem {
  readonly binding: SystemAppBinding;
  readonly route: string;
  readonly action: BindingPlanAction;
  readonly currentAppCid: string | null;
  readonly targetAppCid: string | null;
  readonly willApply: boolean;
  readonly reason?: string;
}

export interface BindingApplyOutcome {
  readonly binding: SystemAppBinding;
  readonly route: string;
  readonly action: BindingPlanAction;
  readonly applied: boolean;
  readonly observedAppCid: string | null;
  readonly reason?: string;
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
  readonly status: "applied" | "up-to-date" | "dry-run";
  readonly previousVersion: string | null;
  readonly previousCid: string | null;
  readonly targetVersion: string;
  readonly targetCid: string;
  readonly observedCid: string | null;
  readonly sha256: string;
  readonly bindingsPlan: readonly BindingPlanItem[];
  readonly bindingsApplied: readonly BindingApplyOutcome[];
  readonly trust: TrustVerdictSummary | null;
  readonly receiptPath: string | null;
}

export interface SystemAppOperationResult {
  readonly kind: "system-app-lifecycle";
  readonly operation: "install" | "upgrade" | "rollback";
  readonly dryRun: boolean;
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
  readonly interactive?: boolean;
}

export interface InstallUpgradeOptions {
  readonly names?: readonly string[];
  readonly all?: boolean;
  readonly version?: string;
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
  readonly to?: string;
  readonly applyBindings?: boolean;
  readonly noBindings?: boolean;
  readonly forceBindings?: boolean;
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
    readonly sha256: string;
    readonly releaseEntry?: ReleaseManifestEntry;
  },
  signal?: AbortSignal,
): Promise<VerifiedSystemAppCar> {
  const actualSha = sha256Hex(carBytes);
  if (actualSha !== expected.sha256) {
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

export function systemAppReceiptPath(
  stateDir: string,
  appName: string,
): string {
  return join(systemAppsDir(stateDir), "receipts", `${appName}.json`);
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

export async function readSystemAppReceipt(
  stateDir: string,
  appName: string,
): Promise<SystemAppReceipt | null> {
  const path = systemAppReceiptPath(stateDir, appName);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HostError(`Local system-app receipt at "${path}" is malformed.`);
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.format !== 1 ||
    rec.name !== appName ||
    typeof rec.current !== "object" ||
    rec.current === null ||
    !Array.isArray(rec.history)
  ) {
    throw new HostError(`Local system-app receipt at "${path}" is malformed.`);
  }
  return parsed as SystemAppReceipt;
}

export async function listSystemAppReceipts(
  stateDir: string,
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
    const appName = entry.slice(0, -".json".length);
    try {
      const receipt = await readSystemAppReceipt(stateDir, appName);
      if (receipt) receipts.push(receipt);
    } catch {
      // Malformed receipt is skipped by listing; individual lookup reports it.
    }
  }
  return receipts;
}

export async function writeSystemAppReceipt(
  stateDir: string,
  receipt: SystemAppReceipt,
): Promise<string> {
  const path = systemAppReceiptPath(stateDir, receipt.name);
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
  readonly targetBindings: readonly SystemAppBinding[];
  readonly previousDeclaredBindings: readonly SystemAppBinding[];
  readonly currentBindingsMap: ReadonlyMap<string, string>;
  readonly previousAppCid: string | null;
  readonly targetAppCid: string;
  readonly noBindings: boolean;
  readonly forceBindings: boolean;
}): BindingPlanItem[] {
  const items: BindingPlanItem[] = [];
  const targetKeys = new Set(params.targetBindings.map(bindingKey));

  for (const binding of params.targetBindings) {
    const key = bindingKey(binding);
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
        action: "update-same-app",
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

  // Symmetric removal of bindings previously owned by this app that are no longer declared.
  for (const prevBinding of params.previousDeclaredBindings) {
    const key = bindingKey(prevBinding);
    if (targetKeys.has(key)) continue;
    const currentAppCid = params.currentBindingsMap.get(key) ?? null;
    if (
      params.previousAppCid !== null &&
      currentAppCid === params.previousAppCid
    ) {
      items.push({
        binding: prevBinding,
        route: formatRouteKey(prevBinding),
        action: "remove-owned",
        currentAppCid,
        targetAppCid: null,
        willApply: !params.noBindings,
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
    if (!item.willApply) continue;
    if (item.action === "create") {
      lines.push(`  + ${item.route} -> ${item.targetAppCid}`);
    } else if (item.action === "update-same-app") {
      lines.push(
        `  ~ ${item.route}: ${item.currentAppCid} -> ${item.targetAppCid}`,
      );
    } else if (item.action === "conflict-other-app") {
      lines.push(
        `  ! ${item.route}: ${item.currentAppCid} -> ${item.targetAppCid} (--force-bindings)`,
      );
    } else if (item.action === "remove-owned") {
      lines.push(`  - ${item.route} (was ${item.currentAppCid})`);
    }
  }
  return lines.join("\n");
}

async function shouldApplyBindings(
  appName: string,
  plan: readonly BindingPlanItem[],
  options: {
    readonly applyBindings?: boolean;
    readonly noBindings?: boolean;
    readonly yes?: boolean;
    readonly signal?: AbortSignal;
  },
  deps: SystemAppLifecycleDeps,
): Promise<boolean> {
  if (options.noBindings) return false;
  const actionable = plan.filter((p) => p.willApply);
  if (actionable.length === 0) return false;
  if (options.applyBindings || options.yes) return true;
  if (deps.interactive && deps.confirmBindings) {
    return deps.confirmBindings(
      formatBindingConfirmationPrompt(appName, plan),
      options.signal,
    );
  }
  syntax(
    `Applying bindings for "${appName}" requires confirmation in non-interactive mode. Pass --yes, --apply-bindings, or --no-bindings.`,
  );
}

async function applyBindingPlan(
  client: WorkbenchClient,
  plan: readonly BindingPlanItem[],
  execute: boolean,
  signal?: AbortSignal,
): Promise<BindingApplyOutcome[]> {
  const outcomes: BindingApplyOutcome[] = [];
  const opts = signal ? { signal } : {};

  for (const item of plan) {
    if (!execute || !item.willApply) {
      outcomes.push({
        binding: item.binding,
        route: item.route,
        action: item.action,
        applied: false,
        observedAppCid: item.currentAppCid,
        ...(item.reason ? { reason: item.reason } : {}),
      });
      continue;
    }

    if (item.action === "remove-owned") {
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
        applied: true,
        observedAppCid: null,
      });
      continue;
    }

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
      applied: true,
      observedAppCid: targetCid,
    });
  }

  // Post-write reread of bindings to confirm actual Host state.
  if (execute && outcomes.some((o) => o.applied)) {
    const reread = await readCurrentBindingsMap(client, signal);
    return outcomes.map((o) => ({
      ...o,
      observedAppCid: reread.get(bindingKey(o.binding)) ?? null,
    }));
  }

  return outcomes;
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

  const hostStatus = await client.hostStatus(
    options.signal ? { signal: options.signal } : undefined,
  );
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
          manifestSource: loaded.source,
          items: [],
        };
      }
    }
  } else {
    targetNames = [...options.names!];
  }

  const items: SystemAppOperationItemResult[] = [];
  const now = deps.now ?? (() => new Date());

  for (const appName of targetNames) {
    const entries = loaded.manifest.apps[appName];
    if (!entries) {
      throw new HostError(
        `System app "${appName}" is not present in release-manifest.json.`,
      );
    }

    const { entry } = selectReleaseManifestEntry(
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
    const existingReceipt = await readSystemAppReceipt(stateDir, appName);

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

    const currentBindingsMap = await readCurrentBindingsMap(
      client,
      options.signal,
    );
    const previousDeclaredBindings = existingReceipt?.current.bindings ?? [];
    const bindingsPlan = planBindingChanges({
      targetBindings: entry.bindings,
      previousDeclaredBindings,
      currentBindingsMap,
      previousAppCid: existingCid,
      targetAppCid: entry.cid,
      noBindings: Boolean(options.noBindings),
      forceBindings: Boolean(options.forceBindings),
    });

    if (options.dryRun) {
      items.push({
        name: appName,
        operation,
        status: "dry-run",
        previousVersion: existingReceipt?.current.version ?? null,
        previousCid: existingCid,
        targetVersion: entry.version,
        targetCid: entry.cid,
        observedCid: existingCid,
        sha256: entry.sha256,
        bindingsPlan,
        bindingsApplied: [],
        trust: null,
        receiptPath: null,
      });
      continue;
    }

    const alreadyAtTarget = existingCid === entry.cid;
    const executeBindings = await shouldApplyBindings(
      appName,
      bindingsPlan,
      options,
      deps,
    );

    let receiptPath: string | null = existingReceipt
      ? systemAppReceiptPath(stateDir, appName)
      : null;

    if (!alreadyAtTarget) {
      const carBytes = await fetchStrictHttpsBytes(entry.url, {
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        allowedHosts: loaded.isOfficial
          ? OFFICIAL_REDIRECT_ALLOWED_HOSTS
          : null,
        timeoutMs: deps.carTimeoutMs ?? DEFAULT_CAR_TIMEOUT_MS,
        maxBytes: deps.maxCarBytes ?? MAX_CAR_BYTES,
        label: `CAR for ${appName}@${entry.version}`,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      const verified = await verifySystemAppCarBytes(
        appName,
        carBytes,
        {
          cid: entry.cid,
          sha256: entry.sha256,
          releaseEntry: entry,
        },
        options.signal,
      );

      await uploadCarWithProbe(
        client,
        verified.rootCid,
        verified.blocks,
        options.signal ? { signal: options.signal } : {},
      );

      await appSet(client, appName, verified.rootCid.toString(), {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(existingCid ? { expect: existingCid } : { replace: false }),
      });

      const carPath = await saveRetainedCar(stateDir, entry.sha256, carBytes);
      const nextCurrent: SystemAppReceiptEntry = {
        version: entry.version,
        cid: verified.rootCid.toString(),
        sha256: entry.sha256,
        carPath,
        installedAt: now().toISOString(),
        manifestSource: loaded.source,
        bindings: entry.bindings,
      };
      const nextHistory: SystemAppReceiptEntry[] = existingReceipt
        ? [existingReceipt.current, ...existingReceipt.history].slice(
            0,
            MAX_RECEIPT_HISTORY,
          )
        : [];
      receiptPath = await writeSystemAppReceipt(stateDir, {
        format: 1,
        name: appName,
        current: nextCurrent,
        history: nextHistory,
      });
    }

    const bindingsApplied = await applyBindingPlan(
      client,
      bindingsPlan,
      executeBindings,
      options.signal,
    );

    const observedCid = await lookupRegisteredAppCid(
      client,
      appName,
      options.signal,
    );
    const trust = await evaluateTrustReadOnly(
      client,
      observedCid ?? entry.cid,
      options.signal,
    );

    items.push({
      name: appName,
      operation,
      status:
        alreadyAtTarget && !bindingsApplied.some((b) => b.applied)
          ? "up-to-date"
          : "applied",
      previousVersion: existingReceipt?.current.version ?? null,
      previousCid: existingCid,
      targetVersion: entry.version,
      targetCid: entry.cid,
      observedCid,
      sha256: entry.sha256,
      bindingsPlan,
      bindingsApplied,
      trust,
      receiptPath,
    });
  }

  return {
    kind: "system-app-lifecycle",
    operation,
    dryRun: Boolean(options.dryRun),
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

  const receipt = await readSystemAppReceipt(stateDir, options.name);
  if (!receipt || receipt.history.length === 0) {
    throw new HostError(
      `No rollback history recorded locally for system app "${options.name}".`,
    );
  }

  let targetEntry: SystemAppReceiptEntry | undefined;
  if (options.to) {
    targetEntry = receipt.history.find(
      (h) => h.version === options.to || h.cid === options.to,
    );
    if (!targetEntry) {
      const available = receipt.history
        .map((h) => `${h.version} (${h.cid})`)
        .join(", ");
      throw new HostError(
        `No rollback target matching "${options.to}" for "${options.name}". History: ${available}.`,
      );
    }
  } else {
    targetEntry = receipt.history[0];
  }

  if (!targetEntry) {
    throw new HostError(`No rollback entry available for "${options.name}".`);
  }

  const existingCid = await lookupRegisteredAppCid(
    client,
    options.name,
    options.signal,
  );
  if (existingCid === null) {
    throw new HostError(
      `System app "${options.name}" is not currently registered on Host.`,
    );
  }

  const currentBindingsMap = await readCurrentBindingsMap(
    client,
    options.signal,
  );
  const bindingsPlan = planBindingChanges({
    targetBindings: targetEntry.bindings,
    previousDeclaredBindings: receipt.current.bindings,
    currentBindingsMap,
    previousAppCid: existingCid,
    targetAppCid: targetEntry.cid,
    noBindings: Boolean(options.noBindings),
    forceBindings: Boolean(options.forceBindings),
  });

  if (options.dryRun) {
    return {
      kind: "system-app-lifecycle",
      operation: "rollback",
      dryRun: true,
      manifestSource: null,
      items: [
        {
          name: options.name,
          operation: "rollback",
          status: "dry-run",
          previousVersion: receipt.current.version,
          previousCid: existingCid,
          targetVersion: targetEntry.version,
          targetCid: targetEntry.cid,
          observedCid: existingCid,
          sha256: targetEntry.sha256,
          bindingsPlan,
          bindingsApplied: [],
          trust: null,
          receiptPath: systemAppReceiptPath(stateDir, options.name),
        },
      ],
    };
  }

  const executeBindings = await shouldApplyBindings(
    options.name,
    bindingsPlan,
    options,
    deps,
  );

  // Offline rollback: verify retained local CAR if available and ensure blocks exist in Host.
  let carRestored = false;
  try {
    const carBytes = await readFile(targetEntry.carPath);
    const verified = await verifySystemAppCarBytes(
      options.name,
      carBytes,
      { cid: targetEntry.cid, sha256: targetEntry.sha256 },
      options.signal,
    );
    await uploadCarWithProbe(
      client,
      verified.rootCid,
      verified.blocks,
      options.signal ? { signal: options.signal } : {},
    );
    carRestored = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (!carRestored) {
    const probe = await client.content.probe(
      { cids: [targetEntry.cid] },
      options.signal ? { signal: options.signal } : undefined,
    );
    const available = probe.states[0] === "complete";
    if (!available) {
      throw new HostError(
        `Cannot roll back "${options.name}" to ${targetEntry.version} (${targetEntry.cid}): local CAR "${targetEntry.carPath}" is missing and CID is not present in Host content store.`,
      );
    }
  }

  if (existingCid !== targetEntry.cid) {
    await appSet(client, options.name, targetEntry.cid, {
      ...(options.signal ? { signal: options.signal } : {}),
      expect: existingCid,
    });
  }

  const bindingsApplied = await applyBindingPlan(
    client,
    bindingsPlan,
    executeBindings,
    options.signal,
  );

  const now = deps.now ?? (() => new Date());
  const nextCurrent: SystemAppReceiptEntry = {
    ...targetEntry,
    installedAt: now().toISOString(),
  };
  const remainingHistory = receipt.history.filter((h) => h !== targetEntry);
  const nextHistory = [receipt.current, ...remainingHistory].slice(
    0,
    MAX_RECEIPT_HISTORY,
  );
  const receiptPath = await writeSystemAppReceipt(stateDir, {
    format: 1,
    name: options.name,
    current: nextCurrent,
    history: nextHistory,
  });

  const observedCid = await lookupRegisteredAppCid(
    client,
    options.name,
    options.signal,
  );
  const trust = await evaluateTrustReadOnly(
    client,
    observedCid ?? targetEntry.cid,
    options.signal,
  );

  return {
    kind: "system-app-lifecycle",
    operation: "rollback",
    dryRun: false,
    manifestSource: null,
    items: [
      {
        name: options.name,
        operation: "rollback",
        status: "applied",
        previousVersion: receipt.current.version,
        previousCid: existingCid,
        targetVersion: targetEntry.version,
        targetCid: targetEntry.cid,
        observedCid,
        sha256: targetEntry.sha256,
        bindingsPlan,
        bindingsApplied,
        trust,
        receiptPath,
      },
    ],
  };
}
