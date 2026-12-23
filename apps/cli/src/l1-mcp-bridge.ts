import { randomBytes } from "node:crypto";
import {
  HostApiError,
  HostError,
  L1IpcError,
  type ActivityView,
} from "@ipab/host-client";
import {
  CallToolResultSchema,
  ErrorCode,
  InitializeResultSchema,
  McpError,
  ReadResourceResultSchema,
  ResourceSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  ToolSchema,
  type CallToolResult,
  type ReadResourceResult,
  type Resource,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  decodePayloadToJsonRpc,
  encodeJsonRpcToPayload,
  McpBridgeError,
} from "./l1-mcp-codec.js";
import {
  isHtmlResourceMimeType,
  wrapHtmlWithUiRelay,
} from "./l1-mcp-ui-relay.js";
import type { WorkbenchClient } from "./workbench-client.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_INITIAL_SYNC_TIMEOUT_MS = 5_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_DISCOVERIES = 4;
const MAX_LIST_PAGES = 64;
const MAX_EXPOSED_TOOL_NAME_LEN = 64;
const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface BridgeOpenSummary {
  readonly status: "ready" | "unavailable";
  readonly toolCount: number;
  readonly resourceCount: number;
  readonly reason?: string;
}

export interface BridgeCatalogDiff {
  readonly toolsChanged: boolean;
  readonly resourcesChanged: boolean;
}

export interface McpAppBridgeRegistryOptions {
  readonly client: WorkbenchClient;
  readonly onCatalogChanged?: (diff: BridgeCatalogDiff) => void;
  readonly pollIntervalMs?: number;
  readonly initialSyncTimeoutMs?: number;
  readonly discoveryTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxConcurrentDiscoveries?: number;
}

interface BridgedGeneration {
  readonly key: string;
  readonly activityId: string;
  readonly sessionId: string;
  readonly token: string;
  readonly tools: readonly Tool[];
  readonly resources: readonly Resource[];
  readonly exposedToRawTool: ReadonlyMap<string, string>;
  readonly rawToExposedTool: ReadonlyMap<string, string>;
  readonly appVisibleRawToExposedTool: ReadonlyMap<string, string>;
  readonly exposedToRawResource: ReadonlyMap<string, string>;
  readonly rawToExposedResource: ReadonlyMap<string, string>;
  readonly abortController: AbortController;
}

const MCP_UI_EXTENSION_CAPABILITY = {
  extensions: {
    "io.modelcontextprotocol/ui": {
      mimeTypes: ["text/html;profile=mcp-app", "text/html"],
    },
  },
} as const;

function isValidUiResourceUri(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("ui://") &&
    value.length > "ui://".length
  );
}

function extractToolMetaUiUris(rawTool: Tool): readonly string[] {
  const rawMeta = rawTool._meta;
  if (!rawMeta || typeof rawMeta !== "object") {
    return [];
  }
  const uris: string[] = [];
  const legacy = rawMeta["ui/resourceUri"];
  if (isValidUiResourceUri(legacy)) {
    uris.push(legacy);
  }
  const rawUi = rawMeta.ui;
  if (rawUi && typeof rawUi === "object" && !Array.isArray(rawUi)) {
    const modern = (rawUi as Record<string, unknown>).resourceUri;
    if (isValidUiResourceUri(modern) && !uris.includes(modern)) {
      uris.push(modern);
    }
  }
  return uris;
}

function isAppVisibleTool(rawTool: Tool): boolean {
  const rawMeta = rawTool._meta;
  if (!rawMeta || typeof rawMeta !== "object") {
    return true;
  }
  const rawUi = rawMeta.ui;
  if (!rawUi || typeof rawUi !== "object" || Array.isArray(rawUi)) {
    return true;
  }
  const visibility = (rawUi as Record<string, unknown>).visibility;
  if (!Array.isArray(visibility)) {
    return true;
  }
  return visibility.includes("app");
}

function isAlreadyInitializedError(error: {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}): boolean {
  if (error.code === -32601) {
    return false;
  }
  const pattern = /\balready\s+initialized\b/iu;
  if (pattern.test(error.message)) {
    return true;
  }
  if (typeof error.data === "string" && pattern.test(error.data)) {
    return true;
  }
  if (
    typeof error.data === "object" &&
    error.data !== null &&
    !Array.isArray(error.data)
  ) {
    const rec = error.data as Record<string, unknown>;
    if (
      rec.code === "ALREADY_INITIALIZED" ||
      (typeof rec.message === "string" && pattern.test(rec.message))
    ) {
      return true;
    }
  }
  return false;
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  createAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    throw createAbortError();
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    promise.catch(() => {});
  }
}

function linkAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  if (!secondary) {
    return { signal: primary, dispose: () => {} };
  }
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  primary.addEventListener("abort", abort, { once: true });
  secondary.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      primary.removeEventListener("abort", abort);
      secondary.removeEventListener("abort", abort);
    },
  };
}

function generationKey(activityId: string, sessionId: string): string {
  return `${activityId}::${sessionId}`;
}

function parseGenerationKey(key: string): {
  readonly activityId: string;
  readonly sessionId: string;
} {
  const sep = key.indexOf("::");
  return {
    activityId: sep >= 0 ? key.slice(0, sep) : "",
    sessionId: sep >= 0 ? key.slice(sep + 2) : "",
  };
}

export function generateBridgeToken(): string {
  // 96 bits of entropy -> 24 lowercase hex characters.
  return randomBytes(12).toString("hex");
}

export function buildExposedToolName(
  token: string,
  seq: number,
  rawName: string,
): string {
  const prefix = `ipab_${token}_${String(seq)}_`;
  const remaining = Math.max(1, MAX_EXPOSED_TOOL_NAME_LEN - prefix.length);
  const sanitized = rawName
    .replace(/[^A-Za-z0-9_-]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  const shortName = (sanitized || "tool").slice(0, remaining);
  return `${prefix}${shortName}`;
}

export function buildExposedResourceUri(token: string, seq: number): string {
  return `ui://ipab-${token}/${String(seq)}/index.html`;
}

function rewriteToolMeta(
  rawTool: Tool,
  rawToExposedResource: ReadonlyMap<string, string>,
): Tool {
  const rawMeta = rawTool._meta;
  if (!rawMeta || typeof rawMeta !== "object") {
    return { ...rawTool };
  }
  let changed = false;
  const nextMeta: Record<string, unknown> = { ...rawMeta };

  if (
    typeof nextMeta["ui/resourceUri"] === "string" &&
    rawToExposedResource.has(nextMeta["ui/resourceUri"])
  ) {
    nextMeta["ui/resourceUri"] = rawToExposedResource.get(
      nextMeta["ui/resourceUri"],
    );
    changed = true;
  }

  const rawUi = nextMeta.ui;
  if (rawUi && typeof rawUi === "object" && !Array.isArray(rawUi)) {
    const uiRec = rawUi as Record<string, unknown>;
    if (
      typeof uiRec.resourceUri === "string" &&
      rawToExposedResource.has(uiRec.resourceUri)
    ) {
      nextMeta.ui = {
        ...uiRec,
        resourceUri: rawToExposedResource.get(uiRec.resourceUri),
      };
      changed = true;
    }
  }

  return changed ? { ...rawTool, _meta: nextMeta } : { ...rawTool };
}

function isSessionUnavailableError(err: unknown): boolean {
  if (err instanceof L1IpcError || err instanceof HostApiError) {
    return (
      err.code === "SESSION_NOT_RUNNING" ||
      err.code === "ACTIVITY_NOT_FOUND" ||
      err.code === "NOT_FOUND" ||
      err.statusCode === 404 ||
      err.statusCode === 409
    );
  }
  if (err instanceof HostError) {
    return (
      err.code === "SESSION_NOT_RUNNING" ||
      err.code === "ACTIVITY_NOT_FOUND" ||
      err.code === "NOT_FOUND"
    );
  }
  return false;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/\r?\n/u, 1)[0] ?? "Bridge request failed.";
  return firstLine.slice(0, 500);
}

function makeToolError(code: string, message: string): CallToolResult {
  const body = { error: { code, message } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
  };
}

function isEligibleRunningActivity(view: ActivityView): view is ActivityView & {
  readonly activeRun: NonNullable<ActivityView["activeRun"]> & {
    readonly sessionId: string;
  };
} {
  return (
    view.activity.processState === "running" &&
    view.activeRun !== null &&
    view.activeRun.status === "running" &&
    typeof view.activeRun.sessionId === "string" &&
    view.activeRun.sessionId.length > 0
  );
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface QueuedDiscovery {
  readonly key: string;
  readonly activityId: string;
  readonly sessionId: string;
  readonly epochAtStart: number;
  forceRetry: boolean;
  priority: boolean;
  readonly promise: Promise<BridgeOpenSummary>;
  readonly resolve: (summary: BridgeOpenSummary) => void;
}

export class McpAppBridgeRegistry {
  private readonly client: WorkbenchClient;
  private readonly onCatalogChanged:
    ((diff: BridgeCatalogDiff) => void) | undefined;
  private readonly pollIntervalMs: number;
  private readonly initialSyncTimeoutMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxConcurrentDiscoveries: number;

  private readonly generations = new Map<string, BridgedGeneration>();
  private readonly negativeCache = new Map<string, string>();
  private readonly inFlightDiscoveries = new Map<
    string,
    Promise<BridgeOpenSummary>
  >();
  private readonly pendingDiscoveryQueue = new Map<string, QueuedDiscovery>();
  private readonly discoveryControllers = new Map<string, AbortController>();
  private readonly activityTeardownEpoch = new Map<string, number>();
  private readonly activityStateVersion = new Map<string, number>();
  private readonly activeSessionByActivity = new Map<string, string>();

  private exposedToolIndex = new Map<
    string,
    { readonly generation: BridgedGeneration; readonly rawToolName: string }
  >();
  private exposedResourceIndex = new Map<
    string,
    {
      readonly generation: BridgedGeneration;
      readonly rawResourceUri: string;
      readonly mimeType: string | undefined;
    }
  >();
  private lastExposedToolKeys: readonly string[] = [];
  private lastExposedResourceKeys: readonly string[] = [];

  private backendCapable: boolean | null = null;
  private activeSnapshotRefreshPromise: Promise<
    readonly Promise<BridgeOpenSummary>[]
  > | null = null;
  private activeDiscoveryWorkers = 0;
  private initialSyncWaitPromise: Promise<void> | null = null;
  private initialSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveInitialSyncWait: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollingActive = false;
  private closed = false;
  private rpcIdCounter = 1;

  constructor(options: McpAppBridgeRegistryOptions) {
    this.client = options.client;
    this.onCatalogChanged = options.onCatalogChanged;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.initialSyncTimeoutMs =
      options.initialSyncTimeoutMs ?? DEFAULT_INITIAL_SYNC_TIMEOUT_MS;
    this.discoveryTimeoutMs =
      options.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxConcurrentDiscoveries =
      options.maxConcurrentDiscoveries ?? DEFAULT_MAX_CONCURRENT_DISCOVERIES;
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private bumpActivityStateVersion(activityId: string): number {
    const next = (this.activityStateVersion.get(activityId) ?? 0) + 1;
    this.activityStateVersion.set(activityId, next);
    return next;
  }

  private nextRpcId(): number {
    const id = this.rpcIdCounter;
    this.rpcIdCounter += 1;
    return id;
  }

  private async checkBackendCapability(): Promise<boolean> {
    if (this.backendCapable === true) {
      return true;
    }
    if (typeof this.client.hostStatus !== "function") {
      return false;
    }
    try {
      const status = await this.client.hostStatus();
      const supported = status.capabilities?.activityExpectedSessionId === true;
      this.backendCapable = supported;
      return supported;
    } catch {
      return false;
    }
  }

  ensureInitialSync(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (!this.initialSyncWaitPromise) {
      const syncPromise = this.syncAll().catch(() => {});
      this.initialSyncWaitPromise = new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (this.initialSyncTimer !== null) {
            clearTimeout(this.initialSyncTimer);
            this.initialSyncTimer = null;
          }
          if (this.resolveInitialSyncWait === finish) {
            this.resolveInitialSyncWait = null;
          }
          resolve();
        };
        this.resolveInitialSyncWait = finish;

        if (this.initialSyncTimeoutMs <= 0) {
          finish();
          return;
        }
        const timer = setTimeout(finish, this.initialSyncTimeoutMs);
        timer.unref();
        this.initialSyncTimer = timer;
        void syncPromise.finally(finish);
      });
    }
    return this.initialSyncWaitPromise;
  }

  startPolling(): void {
    if (this.closed || this.pollingActive || this.pollIntervalMs <= 0) {
      return;
    }
    this.pollingActive = true;
    this.scheduleNextPoll();
  }

  private scheduleNextPoll(): void {
    if (this.closed || !this.pollingActive || this.pollIntervalMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      this.pollTimer = null;
      if (this.closed || !this.pollingActive) return;
      void this.refreshSnapshot()
        .catch(() => {})
        .finally(() => {
          this.scheduleNextPoll();
        });
    }, this.pollIntervalMs);
    timer.unref();
    this.pollTimer = timer;
  }

  close(): void {
    this.closed = true;
    this.pollingActive = false;
    if (this.initialSyncTimer !== null) {
      clearTimeout(this.initialSyncTimer);
      this.initialSyncTimer = null;
    }
    this.resolveInitialSyncWait?.();
    this.resolveInitialSyncWait = null;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const key of [...this.pendingDiscoveryQueue.keys()]) {
      this.cancelQueuedDiscovery(key);
    }
    for (const controller of this.discoveryControllers.values()) {
      controller.abort();
    }
    this.discoveryControllers.clear();
    for (const gen of this.generations.values()) {
      gen.abortController.abort();
    }
    this.generations.clear();
    this.negativeCache.clear();
    this.activityStateVersion.clear();
    this.activeSessionByActivity.clear();
    this.exposedToolIndex.clear();
    this.exposedResourceIndex.clear();
  }

  listTools(): readonly Tool[] {
    const out: Tool[] = [];
    for (const gen of this.generations.values()) {
      out.push(...gen.tools);
    }
    return out;
  }

  listResources(): readonly Resource[] {
    const out: Resource[] = [];
    for (const gen of this.generations.values()) {
      out.push(...gen.resources);
    }
    return out;
  }

  teardownActivity(activityId: string): void {
    this.bumpActivityStateVersion(activityId);
    const nextEpoch = (this.activityTeardownEpoch.get(activityId) ?? 0) + 1;
    this.activityTeardownEpoch.set(activityId, nextEpoch);
    this.activeSessionByActivity.delete(activityId);
    const prefix = `${activityId}::`;
    for (const key of [...this.pendingDiscoveryQueue.keys()]) {
      if (key.startsWith(prefix)) {
        this.cancelQueuedDiscovery(key);
      }
    }
    for (const [key, controller] of [...this.discoveryControllers.entries()]) {
      if (key.startsWith(prefix)) {
        controller.abort();
        this.discoveryControllers.delete(key);
      }
    }
    let removed = false;
    for (const [key, gen] of [...this.generations.entries()]) {
      if (key.startsWith(prefix)) {
        gen.abortController.abort();
        this.generations.delete(key);
        removed = true;
      }
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (key.startsWith(prefix)) {
        this.negativeCache.delete(key);
      }
    }
    if (removed) {
      this.rebuildIndexesAndNotify();
    }
  }

  private teardownGeneration(key: string): void {
    const { activityId, sessionId } = parseGenerationKey(key);
    const removedQueued = this.cancelQueuedDiscovery(key);
    const discController = this.discoveryControllers.get(key);
    if (discController) {
      discController.abort();
      this.discoveryControllers.delete(key);
    }
    const existing = this.generations.get(key);
    let removed = false;
    if (existing) {
      existing.abortController.abort();
      this.generations.delete(key);
      if (
        this.activeSessionByActivity.get(existing.activityId) ===
        existing.sessionId
      ) {
        this.activeSessionByActivity.delete(existing.activityId);
      }
      removed = true;
    } else if (
      (discController || removedQueued) &&
      activityId &&
      this.activeSessionByActivity.get(activityId) === sessionId
    ) {
      this.activeSessionByActivity.delete(activityId);
    }
    if ((discController || existing || removedQueued) && activityId) {
      this.bumpActivityStateVersion(activityId);
      const nextEpoch = (this.activityTeardownEpoch.get(activityId) ?? 0) + 1;
      this.activityTeardownEpoch.set(activityId, nextEpoch);
    }
    this.negativeCache.delete(key);
    if (removed) {
      this.rebuildIndexesAndNotify();
    }
  }

  async syncActivityAfterOpen(
    activityId: string,
    sessionId: string | null | undefined,
  ): Promise<BridgeOpenSummary> {
    if (!sessionId) {
      return {
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "NO_ACTIVE_SESSION",
      };
    }
    const capable = await this.checkBackendCapability();
    if (!capable) {
      return {
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "HOST_MISSING_EXPECTED_SESSION_ID",
      };
    }
    if (this.isClosed()) {
      return {
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "SESSION_UNAVAILABLE",
      };
    }

    // Switch active generation for this activity and cancel/prune any prior generation.
    const targetKey = generationKey(activityId, sessionId);
    this.bumpActivityStateVersion(activityId);
    this.activeSessionByActivity.set(activityId, sessionId);
    const prefix = `${activityId}::`;
    let prunedPublished = false;
    for (const key of [...this.pendingDiscoveryQueue.keys()]) {
      if (key.startsWith(prefix) && key !== targetKey) {
        this.cancelQueuedDiscovery(key);
      }
    }
    for (const [key, controller] of [...this.discoveryControllers.entries()]) {
      if (key.startsWith(prefix) && key !== targetKey) {
        controller.abort();
        this.discoveryControllers.delete(key);
      }
    }
    for (const [key, gen] of [...this.generations.entries()]) {
      if (key.startsWith(prefix) && key !== targetKey) {
        gen.abortController.abort();
        this.generations.delete(key);
        prunedPublished = true;
      }
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (key.startsWith(prefix)) {
        this.negativeCache.delete(key);
      }
    }
    if (prunedPublished) {
      this.rebuildIndexesAndNotify();
    }

    const discoveryPromise = this.enqueueDiscovery(activityId, sessionId, {
      forceRetry: true,
      priority: true,
    });
    const summary = await this.awaitBoundedOpenDiscovery(discoveryPromise);
    this.rebuildIndexesAndNotify();
    return summary;
  }

  refreshSnapshot(): Promise<readonly Promise<BridgeOpenSummary>[]> {
    if (this.closed) return Promise.resolve([]);
    if (this.activeSnapshotRefreshPromise) {
      return this.activeSnapshotRefreshPromise;
    }
    const run = this.performSnapshotRefresh().finally(() => {
      if (this.activeSnapshotRefreshPromise === run) {
        this.activeSnapshotRefreshPromise = null;
      }
    });
    this.activeSnapshotRefreshPromise = run;
    return run;
  }

  async syncAll(): Promise<void> {
    if (this.closed) return;
    const snapshotDiscoveries = await this.refreshSnapshot();
    if (this.isClosed() || snapshotDiscoveries.length === 0) return;
    await Promise.allSettled(snapshotDiscoveries);
  }

  private async performSnapshotRefresh(): Promise<
    readonly Promise<BridgeOpenSummary>[]
  > {
    if (this.closed) return [];
    if (typeof this.client.activityList !== "function") {
      return [];
    }
    const capable = await this.checkBackendCapability();
    if (!capable) {
      return [];
    }

    // Snapshot per-activity state versions before issuing activityList so a
    // concurrent suspend/kill, newer session_open, or newer refresh cannot be
    // overwritten or pruned by a stale activityList response.
    const versionsBefore = new Map(this.activityStateVersion);
    let listed: { activities: ActivityView[] };
    try {
      listed = await this.client.activityList();
    } catch {
      return [];
    }
    if (this.isClosed()) return [];

    const updatedByThisSync = new Set<string>();
    const isModifiedConcurrently = (actId: string): boolean =>
      !updatedByThisSync.has(actId) &&
      (this.activityStateVersion.get(actId) ?? 0) !==
        (versionsBefore.get(actId) ?? 0);

    const liveEligible = new Map<
      string,
      { readonly activityId: string; readonly sessionId: string }
    >();
    for (const view of listed.activities) {
      if (!isEligibleRunningActivity(view)) continue;
      const actId = view.activity.activityId;
      if (isModifiedConcurrently(actId)) {
        continue;
      }
      const sessId = view.activeRun.sessionId;
      if (this.activeSessionByActivity.get(actId) !== sessId) {
        this.bumpActivityStateVersion(actId);
        this.activeSessionByActivity.set(actId, sessId);
        updatedByThisSync.add(actId);
      }
      const key = generationKey(actId, sessId);
      liveEligible.set(key, {
        activityId: actId,
        sessionId: sessId,
      });
    }

    // Prune queued, in-flight, and published generations that are no longer running,
    // skipping any activity whose state version changed while activityList was in flight.
    const prunedActivities = new Set<string>();
    const prunedActiveActivities = new Set<string>();
    for (const [key, item] of [...this.pendingDiscoveryQueue.entries()]) {
      if (!liveEligible.has(key)) {
        if (isModifiedConcurrently(item.activityId)) {
          continue;
        }
        this.cancelQueuedDiscovery(key);
        if (
          this.activeSessionByActivity.get(item.activityId) === item.sessionId
        ) {
          this.activeSessionByActivity.delete(item.activityId);
        }
        prunedActivities.add(item.activityId);
      }
    }
    for (const [key, controller] of [...this.discoveryControllers.entries()]) {
      if (!liveEligible.has(key)) {
        const { activityId: actId, sessionId: sessId } =
          parseGenerationKey(key);
        if (isModifiedConcurrently(actId)) {
          continue;
        }
        controller.abort();
        this.discoveryControllers.delete(key);
        if (this.activeSessionByActivity.get(actId) === sessId) {
          this.activeSessionByActivity.delete(actId);
        }
        prunedActivities.add(actId);
        prunedActiveActivities.add(actId);
      }
    }
    for (const [key, gen] of [...this.generations.entries()]) {
      if (!liveEligible.has(key)) {
        if (isModifiedConcurrently(gen.activityId)) {
          continue;
        }
        gen.abortController.abort();
        this.generations.delete(key);
        if (
          this.activeSessionByActivity.get(gen.activityId) === gen.sessionId
        ) {
          this.activeSessionByActivity.delete(gen.activityId);
        }
        prunedActivities.add(gen.activityId);
        prunedActiveActivities.add(gen.activityId);
      }
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (!liveEligible.has(key)) {
        const { activityId: actId } = parseGenerationKey(key);
        if (isModifiedConcurrently(actId)) {
          continue;
        }
        this.negativeCache.delete(key);
        prunedActivities.add(actId);
      }
    }
    for (const actId of prunedActiveActivities) {
      const nextEpoch = (this.activityTeardownEpoch.get(actId) ?? 0) + 1;
      this.activityTeardownEpoch.set(actId, nextEpoch);
    }
    for (const actId of prunedActivities) {
      if (!updatedByThisSync.has(actId)) {
        this.bumpActivityStateVersion(actId);
      }
    }
    if (prunedActivities.size > 0) {
      this.rebuildIndexesAndNotify();
    }

    // Enqueue newly observed generations into the unified deduplicated bounded
    // discovery queue without blocking subsequent serial activityList refreshes.
    const snapshotDiscoveries: Promise<BridgeOpenSummary>[] = [];
    for (const [key, item] of liveEligible) {
      if (this.generations.has(key) || this.negativeCache.has(key)) {
        continue;
      }
      snapshotDiscoveries.push(
        this.enqueueDiscovery(item.activityId, item.sessionId),
      );
    }
    this.pumpDiscoveryQueue();
    return snapshotDiscoveries;
  }

  private enqueueDiscovery(
    activityId: string,
    sessionId: string,
    options?: { readonly forceRetry?: boolean; readonly priority?: boolean },
  ): Promise<BridgeOpenSummary> {
    if (this.closed) {
      return Promise.resolve({
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "SESSION_UNAVAILABLE",
      });
    }
    const key = generationKey(activityId, sessionId);
    const existing = this.generations.get(key);
    if (existing) {
      return Promise.resolve({
        status: "ready",
        toolCount: existing.tools.length,
        resourceCount: existing.resources.length,
      });
    }
    if (!options?.forceRetry) {
      const cachedReason = this.negativeCache.get(key);
      if (cachedReason !== undefined) {
        return Promise.resolve({
          status: "unavailable",
          toolCount: 0,
          resourceCount: 0,
          reason: cachedReason,
        });
      }
    } else {
      this.negativeCache.delete(key);
    }
    const inFlight = this.inFlightDiscoveries.get(key);
    if (inFlight) {
      const queued = this.pendingDiscoveryQueue.get(key);
      if (queued) {
        if (options?.forceRetry) {
          queued.forceRetry = true;
        }
        if (options?.priority) {
          queued.priority = true;
        }
      }
      return inFlight;
    }

    let resolve!: (summary: BridgeOpenSummary) => void;
    const promise = new Promise<BridgeOpenSummary>((r) => {
      resolve = r;
    });
    const entry: QueuedDiscovery = {
      key,
      activityId,
      sessionId,
      epochAtStart: this.activityTeardownEpoch.get(activityId) ?? 0,
      forceRetry: options?.forceRetry === true,
      priority: options?.priority === true,
      promise,
      resolve,
    };
    this.inFlightDiscoveries.set(key, promise);
    this.pendingDiscoveryQueue.set(key, entry);
    this.pumpDiscoveryQueue();
    return promise;
  }

  private cancelQueuedDiscovery(key: string): boolean {
    const queued = this.pendingDiscoveryQueue.get(key);
    if (!queued) {
      return false;
    }
    this.pendingDiscoveryQueue.delete(key);
    if (this.inFlightDiscoveries.get(key) === queued.promise) {
      this.inFlightDiscoveries.delete(key);
    }
    queued.resolve({
      status: "unavailable",
      toolCount: 0,
      resourceCount: 0,
      reason: "SESSION_UNAVAILABLE",
    });
    return true;
  }

  private takeNextQueuedDiscovery(): QueuedDiscovery | undefined {
    let fallback: QueuedDiscovery | undefined;
    for (const item of this.pendingDiscoveryQueue.values()) {
      if (item.priority) {
        this.pendingDiscoveryQueue.delete(item.key);
        return item;
      }
      if (!fallback) {
        fallback = item;
      }
    }
    if (fallback) {
      this.pendingDiscoveryQueue.delete(fallback.key);
    }
    return fallback;
  }

  private awaitBoundedOpenDiscovery(
    discoveryPromise: Promise<BridgeOpenSummary>,
  ): Promise<BridgeOpenSummary> {
    if (this.discoveryTimeoutMs <= 0) {
      return discoveryPromise;
    }
    return new Promise<BridgeOpenSummary>((resolve) => {
      let settled = false;
      const finish = (summary: BridgeOpenSummary) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(summary);
      };
      const timer = setTimeout(() => {
        finish({
          status: "unavailable",
          toolCount: 0,
          resourceCount: 0,
          reason: "DISCOVERY_TIMEOUT",
        });
      }, this.discoveryTimeoutMs);
      timer.unref();
      void discoveryPromise.then(finish);
    });
  }

  private pumpDiscoveryQueue(): void {
    while (
      !this.closed &&
      this.activeDiscoveryWorkers < this.maxConcurrentDiscoveries &&
      this.pendingDiscoveryQueue.size > 0
    ) {
      this.activeDiscoveryWorkers += 1;
      void this.runDiscoveryWorker().finally(() => {
        this.activeDiscoveryWorkers -= 1;
        if (!this.closed && this.pendingDiscoveryQueue.size > 0) {
          this.pumpDiscoveryQueue();
        }
      });
    }
  }

  private async runDiscoveryWorker(): Promise<void> {
    while (!this.closed) {
      const item = this.takeNextQueuedDiscovery();
      if (!item) {
        break;
      }

      let summary: BridgeOpenSummary;
      try {
        const existing = this.generations.get(item.key);
        if (existing) {
          summary = {
            status: "ready",
            toolCount: existing.tools.length,
            resourceCount: existing.resources.length,
          };
        } else if (
          this.activeSessionByActivity.get(item.activityId) !==
            item.sessionId ||
          (this.activityTeardownEpoch.get(item.activityId) ?? 0) !==
            item.epochAtStart
        ) {
          summary = {
            status: "unavailable",
            toolCount: 0,
            resourceCount: 0,
            reason: "SESSION_UNAVAILABLE",
          };
        } else {
          const cachedReason = item.forceRetry
            ? undefined
            : this.negativeCache.get(item.key);
          if (cachedReason !== undefined) {
            summary = {
              status: "unavailable",
              toolCount: 0,
              resourceCount: 0,
              reason: cachedReason,
            };
          } else {
            if (item.forceRetry) {
              this.negativeCache.delete(item.key);
            }
            summary = await this.executeDiscovery(
              item.activityId,
              item.sessionId,
              item.epochAtStart,
            );
            if (!this.isClosed() && summary.status === "ready") {
              this.rebuildIndexesAndNotify();
            }
          }
        }
      } finally {
        if (this.inFlightDiscoveries.get(item.key) === item.promise) {
          this.inFlightDiscoveries.delete(item.key);
        }
      }
      item.resolve(summary);
    }
  }

  private executeDiscovery(
    activityId: string,
    sessionId: string,
    epochAtStart: number,
  ): Promise<BridgeOpenSummary> {
    const key = generationKey(activityId, sessionId);
    const controller = new AbortController();
    this.discoveryControllers.set(key, controller);

    return this.performDiscovery(
      activityId,
      sessionId,
      epochAtStart,
      controller,
    )
      .catch((err): BridgeOpenSummary => {
        const reason =
          err instanceof McpBridgeError
            ? err.code
            : isSessionUnavailableError(err)
              ? "SESSION_UNAVAILABLE"
              : "NOT_MCP_APP";
        const stillCurrent =
          !this.closed &&
          !controller.signal.aborted &&
          (this.activityTeardownEpoch.get(activityId) ?? 0) === epochAtStart &&
          this.activeSessionByActivity.get(activityId) === sessionId;
        if (stillCurrent && reason !== "SESSION_UNAVAILABLE") {
          this.negativeCache.set(key, reason);
        }
        return {
          status: "unavailable",
          toolCount: 0,
          resourceCount: 0,
          reason,
        };
      })
      .finally(() => {
        if (this.discoveryControllers.get(key) === controller) {
          this.discoveryControllers.delete(key);
        }
      });
  }

  private async performDiscovery(
    activityId: string,
    sessionId: string,
    epochAtStart: number,
    controller: AbortController,
  ): Promise<BridgeOpenSummary> {
    const deadlineController = new AbortController();
    let timedOut = false;
    const linked = linkAbortSignals(
      controller.signal,
      deadlineController.signal,
    );
    const deadlineMs = Date.now() + this.discoveryTimeoutMs;
    const deadlineTimer = setTimeout(
      () => {
        timedOut = true;
        deadlineController.abort();
      },
      Math.max(0, this.discoveryTimeoutMs),
    );
    deadlineTimer.unref();

    const isCurrentGeneration = (): boolean =>
      !this.closed &&
      !timedOut &&
      !linked.signal.aborted &&
      (this.activityTeardownEpoch.get(activityId) ?? 0) === epochAtStart &&
      this.activeSessionByActivity.get(activityId) === sessionId;

    const timeoutError = (): McpBridgeError =>
      new McpBridgeError(
        "DISCOVERY_TIMEOUT",
        `MCP discovery for activity "${activityId}" exceeded ${String(this.discoveryTimeoutMs)}ms.`,
      );

    const abortError = (): McpBridgeError =>
      timedOut
        ? timeoutError()
        : new McpBridgeError(
            "SESSION_UNAVAILABLE",
            `Discovery for activity "${activityId}" was cancelled because the session changed or stopped.`,
          );

    const remainingMs = (): number => {
      if (timedOut) {
        throw timeoutError();
      }
      const rem = deadlineMs - Date.now();
      if (rem <= 0) {
        timedOut = true;
        deadlineController.abort();
        throw timeoutError();
      }
      return rem;
    };

    try {
      const sendRpc = async (
        method: string,
        params?: Record<string, unknown>,
      ): Promise<{
        result?: unknown;
        error?: { code: number; message: string; data?: unknown };
      }> => {
        if (!isCurrentGeneration()) {
          throw abortError();
        }
        const rpcId = this.nextRpcId();
        const payload = encodeJsonRpcToPayload({
          jsonrpc: "2.0",
          id: rpcId,
          method,
          ...(params !== undefined ? { params } : {}),
        });
        const responsePayload = await raceWithAbort(
          this.client.activityRequest(
            {
              activityId,
              expectedSessionId: sessionId,
              payload,
              timeoutMilliseconds: remainingMs(),
            },
            { signal: linked.signal },
          ),
          linked.signal,
          abortError,
        );
        if (!isCurrentGeneration()) {
          throw abortError();
        }
        const rpc = decodePayloadToJsonRpc(responsePayload, rpcId);
        return {
          ...(rpc.result !== undefined ? { result: rpc.result } : {}),
          ...(rpc.error !== undefined ? { error: rpc.error } : {}),
        };
      };

      // 1. initialize (or read-only verification if explicitly already initialized)
      const initResp = await sendRpc("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: MCP_UI_EXTENSION_CAPABILITY,
        clientInfo: { name: "ipab-mcp-bridge", version: "0.1.0" },
      });

      let rawTools: Tool[] = [];
      let allRawResources: Resource[] = [];

      if (initResp.error) {
        if (!isAlreadyInitializedError(initResp.error)) {
          throw new McpBridgeError(
            "NOT_MCP_APP",
            initResp.error.message ||
              "Downstream initialize returned an RPC error.",
          );
        }
        // Read-only verification against an already-initialized MCP App session.
        const toolsRes = await this.fetchPaginatedList<Tool>(
          sendRpc,
          "tools/list",
          "tools",
          (item) => {
            const parsed = ToolSchema.safeParse(item);
            return parsed.success
              ? { key: parsed.data.name, value: parsed.data }
              : null;
          },
        );
        const resourcesRes = await this.fetchPaginatedList<Resource>(
          sendRpc,
          "resources/list",
          "resources",
          (item) => {
            const parsed = ResourceSchema.safeParse(item);
            return parsed.success
              ? { key: parsed.data.uri, value: parsed.data }
              : null;
          },
        );
        if (!toolsRes.supported && !resourcesRes.supported) {
          throw new McpBridgeError(
            "NOT_MCP_APP",
            "Downstream app reported already initialized but exposed neither tools/list nor resources/list.",
          );
        }
        rawTools = toolsRes.items;
        allRawResources = resourcesRes.items;
      } else {
        const parsedInit = InitializeResultSchema.safeParse(initResp.result);
        if (!parsedInit.success) {
          throw new McpBridgeError(
            "NOT_MCP_APP",
            "Downstream initialize did not return a valid MCP InitializeResult.",
          );
        }
        if (
          !SUPPORTED_PROTOCOL_VERSIONS.includes(parsedInit.data.protocolVersion)
        ) {
          throw new McpBridgeError(
            "UNSUPPORTED_PROTOCOL_VERSION",
            `Downstream initialize returned unsupported MCP protocolVersion "${parsedInit.data.protocolVersion}".`,
          );
        }
        const negotiatedCaps = parsedInit.data.capabilities;
        const hasToolsCap = negotiatedCaps.tools !== undefined;
        const hasResourcesCap = negotiatedCaps.resources !== undefined;

        // 2. notifications/initialized (bounded by the same per-generation deadline)
        if (!isCurrentGeneration()) {
          throw abortError();
        }
        remainingMs();
        await raceWithAbort(
          this.client.activityNotify(
            {
              activityId,
              expectedSessionId: sessionId,
              payload: encodeJsonRpcToPayload({
                jsonrpc: "2.0",
                method: "notifications/initialized",
              }),
            },
            { signal: linked.signal },
          ),
          linked.signal,
          abortError,
        );
        if (!isCurrentGeneration()) {
          throw abortError();
        }

        // 3. Capability-driven paginated tools/list
        if (hasToolsCap) {
          const toolsRes = await this.fetchPaginatedList<Tool>(
            sendRpc,
            "tools/list",
            "tools",
            (item) => {
              const parsed = ToolSchema.safeParse(item);
              return parsed.success
                ? { key: parsed.data.name, value: parsed.data }
                : null;
            },
          );
          rawTools = toolsRes.items;
        }

        // 4. Capability-driven paginated resources/list
        if (hasResourcesCap) {
          const resourcesRes = await this.fetchPaginatedList<Resource>(
            sendRpc,
            "resources/list",
            "resources",
            (item) => {
              const parsed = ResourceSchema.safeParse(item);
              return parsed.success
                ? { key: parsed.data.uri, value: parsed.data }
                : null;
            },
          );
          allRawResources = resourcesRes.items;
        }
      }

      const rawUiResources = allRawResources.filter((r) =>
        isValidUiResourceUri(r.uri),
      );

      if (!isCurrentGeneration()) {
        throw abortError();
      }

      const token = generateBridgeToken();
      const rawToExposedResource = new Map<string, string>();
      const exposedToRawResource = new Map<string, string>();
      const exposedResources: Resource[] = [];
      let resourceSeq = 0;

      for (const rawRes of rawUiResources) {
        const exposedUri = buildExposedResourceUri(token, resourceSeq);
        resourceSeq += 1;
        rawToExposedResource.set(rawRes.uri, exposedUri);
        exposedToRawResource.set(exposedUri, rawRes.uri);
        exposedResources.push({
          ...rawRes,
          uri: exposedUri,
        });
      }

      // Also map valid ui:// URIs referenced only by tool _meta so they are rewritten
      // and readable via resources/read in the same generation.
      for (const rawTool of rawTools) {
        for (const metaUri of extractToolMetaUiUris(rawTool)) {
          if (!rawToExposedResource.has(metaUri)) {
            const exposedUri = buildExposedResourceUri(token, resourceSeq);
            resourceSeq += 1;
            rawToExposedResource.set(metaUri, exposedUri);
            exposedToRawResource.set(exposedUri, metaUri);
          }
        }
      }

      const rawToExposedTool = new Map<string, string>();
      const exposedToRawTool = new Map<string, string>();
      const appVisibleRawToExposedTool = new Map<string, string>();
      const exposedTools: Tool[] = [];

      for (let i = 0; i < rawTools.length; i += 1) {
        const rawTool = rawTools[i]!;
        const exposedName = buildExposedToolName(token, i, rawTool.name);
        rawToExposedTool.set(rawTool.name, exposedName);
        exposedToRawTool.set(exposedName, rawTool.name);
        if (isAppVisibleTool(rawTool)) {
          appVisibleRawToExposedTool.set(rawTool.name, exposedName);
        }
        const rewritten = rewriteToolMeta(rawTool, rawToExposedResource);
        exposedTools.push({
          ...rewritten,
          name: exposedName,
        });
      }

      if (exposedTools.length === 0 && exposedResources.length === 0) {
        throw new McpBridgeError(
          "NO_BRIDGEABLE_CAPABILITIES",
          `Downstream MCP App for activity "${activityId}" exposed no tools or ui:// resources.`,
        );
      }

      if (!isCurrentGeneration()) {
        throw abortError();
      }

      const key = generationKey(activityId, sessionId);
      this.generations.set(key, {
        key,
        activityId,
        sessionId,
        token,
        tools: exposedTools,
        resources: exposedResources,
        exposedToRawTool,
        rawToExposedTool,
        appVisibleRawToExposedTool,
        exposedToRawResource,
        rawToExposedResource,
        abortController: new AbortController(),
      });
      this.negativeCache.delete(key);

      return {
        status: "ready",
        toolCount: exposedTools.length,
        resourceCount: exposedResources.length,
      };
    } finally {
      clearTimeout(deadlineTimer);
      linked.dispose();
    }
  }

  private async fetchPaginatedList<T>(
    sendRpc: (
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<{
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    }>,
    method: string,
    arrayField: string,
    parseItem: (
      item: unknown,
    ) => { readonly key: string; readonly value: T } | null,
  ): Promise<{ readonly items: T[]; readonly supported: boolean }> {
    const items: T[] = [];
    const seenKeys = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const resp = await sendRpc(
        method,
        cursor !== undefined ? { cursor } : {},
      );
      if (resp.error) {
        // Method not found (-32601) means the app simply does not expose this capability.
        if (resp.error.code === -32601 && page === 0) {
          return { items: [], supported: false };
        }
        throw new McpBridgeError(
          "DOWNSTREAM_RPC_ERROR",
          `Downstream ${method} failed: ${resp.error.message}`,
          resp.error.code,
        );
      }
      if (
        typeof resp.result !== "object" ||
        resp.result === null ||
        Array.isArray(resp.result)
      ) {
        throw new McpBridgeError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          `Downstream ${method} returned a non-object result.`,
        );
      }
      const record = resp.result as Record<string, unknown>;
      const pageItems = record[arrayField];
      if (!Array.isArray(pageItems)) {
        throw new McpBridgeError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          `Downstream ${method} response is missing array field "${arrayField}".`,
        );
      }
      for (const entry of pageItems) {
        const parsed = parseItem(entry);
        if (!parsed) {
          throw new McpBridgeError(
            "DOWNSTREAM_PROTOCOL_ERROR",
            `Downstream ${method} returned an invalid item.`,
          );
        }
        if (seenKeys.has(parsed.key)) {
          throw new McpBridgeError(
            "DOWNSTREAM_PROTOCOL_ERROR",
            `Downstream ${method} returned duplicate entry "${parsed.key}".`,
          );
        }
        seenKeys.add(parsed.key);
        items.push(parsed.value);
      }

      const nextCursor = record.nextCursor;
      if (
        nextCursor === undefined ||
        nextCursor === null ||
        nextCursor === ""
      ) {
        return { items, supported: true };
      }
      if (typeof nextCursor !== "string") {
        throw new McpBridgeError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          `Downstream ${method} returned a non-string nextCursor.`,
        );
      }
      if (seenCursors.has(nextCursor)) {
        throw new McpBridgeError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          `Downstream ${method} returned a duplicate pagination cursor.`,
        );
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    throw new McpBridgeError(
      "DOWNSTREAM_PROTOCOL_ERROR",
      `Downstream ${method} exceeded maximum page limit (${String(MAX_LIST_PAGES)}).`,
    );
  }

  private rebuildIndexesAndNotify(): void {
    const nextToolIndex = new Map<
      string,
      { readonly generation: BridgedGeneration; readonly rawToolName: string }
    >();
    const nextResourceIndex = new Map<
      string,
      {
        readonly generation: BridgedGeneration;
        readonly rawResourceUri: string;
        readonly mimeType: string | undefined;
      }
    >();

    for (const gen of this.generations.values()) {
      for (const [exposedName, rawToolName] of gen.exposedToRawTool) {
        nextToolIndex.set(exposedName, { generation: gen, rawToolName });
      }
      const listedMimeByUri = new Map<string, string | undefined>();
      for (const res of gen.resources) {
        listedMimeByUri.set(res.uri, res.mimeType);
      }
      for (const [exposedUri, rawResourceUri] of gen.exposedToRawResource) {
        nextResourceIndex.set(exposedUri, {
          generation: gen,
          rawResourceUri,
          mimeType: listedMimeByUri.get(exposedUri),
        });
      }
    }

    const nextToolKeys = [...nextToolIndex.keys()].sort();
    const nextResourceKeys = [...nextResourceIndex.keys()].sort();

    const toolsChanged = !sameStringSet(this.lastExposedToolKeys, nextToolKeys);
    const resourcesChanged = !sameStringSet(
      this.lastExposedResourceKeys,
      nextResourceKeys,
    );

    this.exposedToolIndex = nextToolIndex;
    this.exposedResourceIndex = nextResourceIndex;
    this.lastExposedToolKeys = nextToolKeys;
    this.lastExposedResourceKeys = nextResourceKeys;

    if (!this.closed && (toolsChanged || resourcesChanged)) {
      this.onCatalogChanged?.({ toolsChanged, resourcesChanged });
    }
  }

  private isGenerationLive(generation: BridgedGeneration): boolean {
    return (
      !this.closed &&
      !generation.abortController.signal.aborted &&
      this.generations.get(generation.key) === generation &&
      this.activeSessionByActivity.get(generation.activityId) ===
        generation.sessionId
    );
  }

  async callBridgedTool(
    exposedName: string,
    args: Record<string, unknown> | undefined,
    callerSignal?: AbortSignal,
  ): Promise<CallToolResult> {
    const target = this.exposedToolIndex.get(exposedName);
    if (!target || !this.isGenerationLive(target.generation)) {
      return makeToolError(
        "SESSION_UNAVAILABLE",
        `Bridged tool "${exposedName}" is no longer available (session ended or unknown).`,
      );
    }

    const { generation, rawToolName } = target;
    const rpcId = this.nextRpcId();
    let payload;
    try {
      payload = encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: rpcId,
        method: "tools/call",
        params: {
          name: rawToolName,
          arguments: args ?? {},
        },
      });
    } catch (err) {
      if (err instanceof McpBridgeError) {
        return makeToolError(err.code, err.message);
      }
      return makeToolError("BRIDGE_ENCODE_ERROR", sanitizeErrorMessage(err));
    }

    const linked = linkAbortSignals(
      generation.abortController.signal,
      callerSignal,
    );
    try {
      const responsePayload = await raceWithAbort(
        this.client.activityRequest(
          {
            activityId: generation.activityId,
            expectedSessionId: generation.sessionId,
            payload,
            timeoutMilliseconds: this.requestTimeoutMs,
          },
          { signal: linked.signal },
        ),
        linked.signal,
        () =>
          new McpBridgeError(
            "SESSION_UNAVAILABLE",
            `App session for "${exposedName}" ended or request was cancelled.`,
          ),
      );
      if (!this.isGenerationLive(generation) || linked.signal.aborted) {
        return makeToolError(
          "SESSION_UNAVAILABLE",
          `App session for "${exposedName}" is no longer running.`,
        );
      }
      const rpc = decodePayloadToJsonRpc(responsePayload, rpcId);
      if (rpc.error) {
        return makeToolError(
          "DOWNSTREAM_RPC_ERROR",
          rpc.error.message || "Downstream tool call returned an RPC error.",
        );
      }
      if (
        typeof rpc.result !== "object" ||
        rpc.result === null ||
        Array.isArray(rpc.result) ||
        !Array.isArray((rpc.result as { content?: unknown }).content)
      ) {
        return makeToolError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          "Downstream tools/call returned a result missing a valid content array.",
        );
      }
      const parsedResult = CallToolResultSchema.safeParse(rpc.result);
      if (!parsedResult.success) {
        return makeToolError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          "Downstream tools/call returned a result that does not match MCP CallToolResult schema.",
        );
      }
      return parsedResult.data;
    } catch (err) {
      if (isSessionUnavailableError(err)) {
        this.teardownGeneration(generation.key);
        return makeToolError(
          "SESSION_UNAVAILABLE",
          `App session for "${exposedName}" is no longer running.`,
        );
      }
      if (err instanceof McpBridgeError) {
        return makeToolError(err.code, err.message);
      }
      return makeToolError("BRIDGE_CALL_FAILED", sanitizeErrorMessage(err));
    } finally {
      linked.dispose();
    }
  }

  async readBridgedResource(
    exposedUri: string,
    callerSignal?: AbortSignal,
  ): Promise<ReadResourceResult> {
    const target = this.exposedResourceIndex.get(exposedUri);
    if (!target || !this.isGenerationLive(target.generation)) {
      throw new McpError(
        -32002,
        `SESSION_UNAVAILABLE: Bridged resource "${exposedUri}" is no longer available.`,
      );
    }

    const { generation, rawResourceUri, mimeType } = target;
    const rpcId = this.nextRpcId();
    let payload;
    try {
      payload = encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: rpcId,
        method: "resources/read",
        params: { uri: rawResourceUri },
      });
    } catch (err) {
      throw new McpError(
        ErrorCode.InternalError,
        err instanceof McpBridgeError
          ? `${err.code}: ${err.message}`
          : sanitizeErrorMessage(err),
      );
    }

    const linked = linkAbortSignals(
      generation.abortController.signal,
      callerSignal,
    );
    try {
      const responsePayload = await raceWithAbort(
        this.client.activityRequest(
          {
            activityId: generation.activityId,
            expectedSessionId: generation.sessionId,
            payload,
            timeoutMilliseconds: this.requestTimeoutMs,
          },
          { signal: linked.signal },
        ),
        linked.signal,
        () =>
          new McpError(
            -32002,
            `SESSION_UNAVAILABLE: App session for "${exposedUri}" ended or request was cancelled.`,
          ),
      );
      if (!this.isGenerationLive(generation) || linked.signal.aborted) {
        throw new McpError(
          -32002,
          `SESSION_UNAVAILABLE: App session for "${exposedUri}" is no longer running.`,
        );
      }
      const rpc = decodePayloadToJsonRpc(responsePayload, rpcId);
      if (rpc.error) {
        throw new McpError(
          rpc.error.code === -32002 ? -32002 : ErrorCode.InternalError,
          rpc.error.message ||
            "Downstream resources/read returned an RPC error.",
        );
      }
      const parsedResult = ReadResourceResultSchema.safeParse(rpc.result);
      if (!parsedResult.success) {
        throw new McpError(
          ErrorCode.InternalError,
          "DOWNSTREAM_PROTOCOL_ERROR: Downstream resources/read returned a result that does not match MCP ReadResourceResult schema.",
        );
      }

      const rawResult = parsedResult.data;
      const rewrittenContents = rawResult.contents.map((item) => {
        const effectiveMime = item.mimeType ?? mimeType;
        const rewrittenUri =
          generation.rawToExposedResource.get(item.uri) ?? exposedUri;
        if (
          "text" in item &&
          typeof item.text === "string" &&
          isHtmlResourceMimeType(effectiveMime)
        ) {
          return {
            ...item,
            uri: rewrittenUri,
            text: wrapHtmlWithUiRelay({
              originalHtml: item.text,
              rawToExposedTool: generation.appVisibleRawToExposedTool,
              rawToExposedResource: generation.rawToExposedResource,
            }),
          };
        }
        return {
          ...item,
          uri: rewrittenUri,
        };
      });

      return {
        ...rawResult,
        contents: rewrittenContents,
      };
    } catch (err) {
      if (err instanceof McpError) {
        throw err;
      }
      if (isSessionUnavailableError(err)) {
        this.teardownGeneration(generation.key);
        throw new McpError(
          -32002,
          `SESSION_UNAVAILABLE: App session for "${exposedUri}" is no longer running.`,
        );
      }
      if (err instanceof McpBridgeError) {
        throw new McpError(
          ErrorCode.InternalError,
          `${err.code}: ${err.message}`,
        );
      }
      throw new McpError(ErrorCode.InternalError, sanitizeErrorMessage(err));
    } finally {
      linked.dispose();
    }
  }
}
