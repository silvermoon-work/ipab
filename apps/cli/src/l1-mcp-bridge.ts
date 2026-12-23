import { randomBytes } from "node:crypto";
import {
  HostApiError,
  HostError,
  L1IpcError,
  type ActivityView,
} from "@ipab/host-client";
import {
  ErrorCode,
  McpError,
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
  readonly exposedToRawResource: ReadonlyMap<string, string>;
  readonly rawToExposedResource: ReadonlyMap<string, string>;
}

function generationKey(activityId: string, sessionId: string): string {
  return `${activityId}::${sessionId}`;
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

export class McpAppBridgeRegistry {
  private readonly client: WorkbenchClient;
  private readonly onCatalogChanged:
    ((diff: BridgeCatalogDiff) => void) | undefined;
  private readonly pollIntervalMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxConcurrentDiscoveries: number;

  private readonly generations = new Map<string, BridgedGeneration>();
  private readonly negativeCache = new Map<string, string>();
  private readonly inFlightDiscoveries = new Map<
    string,
    Promise<BridgeOpenSummary>
  >();
  private readonly activityTeardownEpoch = new Map<string, number>();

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
  private initialSyncPromise: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollingActive = false;
  private closed = false;
  private rpcIdCounter = 1;

  constructor(options: McpAppBridgeRegistryOptions) {
    this.client = options.client;
    this.onCatalogChanged = options.onCatalogChanged;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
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
    if (!this.initialSyncPromise) {
      this.initialSyncPromise = this.syncAll().catch(() => {});
    }
    return this.initialSyncPromise;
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
      void this.syncAll()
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
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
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
    const nextEpoch = (this.activityTeardownEpoch.get(activityId) ?? 0) + 1;
    this.activityTeardownEpoch.set(activityId, nextEpoch);
    const prefix = `${activityId}::`;
    let removed = false;
    for (const key of [...this.generations.keys()]) {
      if (key.startsWith(prefix)) {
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
    const removed = this.generations.delete(key);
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

    // Remove any previous generation for this activity before discovering the new one.
    const targetKey = generationKey(activityId, sessionId);
    const prefix = `${activityId}::`;
    for (const key of [...this.generations.keys()]) {
      if (key.startsWith(prefix) && key !== targetKey) {
        this.generations.delete(key);
      }
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (key.startsWith(prefix) && key !== targetKey) {
        this.negativeCache.delete(key);
      }
    }

    const epochBefore = this.activityTeardownEpoch.get(activityId) ?? 0;
    const summary = await this.discoverGeneration(
      activityId,
      sessionId,
      epochBefore,
    );
    this.rebuildIndexesAndNotify();
    return summary;
  }

  async syncAll(): Promise<void> {
    if (this.closed) return;
    if (typeof this.client.activityList !== "function") {
      return;
    }
    const capable = await this.checkBackendCapability();
    if (!capable) {
      return;
    }

    // Snapshot teardown epochs before issuing activityList so a concurrent
    // suspend/kill cannot be resurrected by a stale list response.
    const epochsBefore = new Map(this.activityTeardownEpoch);
    let listed: { activities: ActivityView[] };
    try {
      listed = await this.client.activityList();
    } catch {
      return;
    }
    if (this.isClosed()) return;

    const liveEligible = new Map<
      string,
      { readonly activityId: string; readonly sessionId: string }
    >();
    for (const view of listed.activities) {
      if (!isEligibleRunningActivity(view)) continue;
      const actId = view.activity.activityId;
      if (
        (this.activityTeardownEpoch.get(actId) ?? 0) !==
        (epochsBefore.get(actId) ?? 0)
      ) {
        continue;
      }
      const key = generationKey(actId, view.activeRun.sessionId);
      liveEligible.set(key, {
        activityId: actId,
        sessionId: view.activeRun.sessionId,
      });
    }

    // Prune generations that are no longer running.
    for (const key of [...this.generations.keys()]) {
      if (!liveEligible.has(key)) {
        this.generations.delete(key);
      }
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (!liveEligible.has(key)) {
        this.negativeCache.delete(key);
      }
    }

    // Discover newly observed generations with bounded concurrency.
    const toDiscover: { activityId: string; sessionId: string }[] = [];
    for (const [key, item] of liveEligible) {
      if (this.generations.has(key) || this.negativeCache.has(key)) {
        continue;
      }
      toDiscover.push(item);
    }

    if (toDiscover.length > 0) {
      const queue = [...toDiscover];
      const workerCount = Math.min(this.maxConcurrentDiscoveries, queue.length);
      const worker = async (): Promise<void> => {
        while (queue.length > 0 && !this.closed) {
          const item = queue.shift();
          if (!item) break;
          const epochAtStart =
            this.activityTeardownEpoch.get(item.activityId) ?? 0;
          await this.discoverGeneration(
            item.activityId,
            item.sessionId,
            epochAtStart,
          );
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    this.rebuildIndexesAndNotify();
  }

  private discoverGeneration(
    activityId: string,
    sessionId: string,
    epochAtStart: number,
  ): Promise<BridgeOpenSummary> {
    const key = generationKey(activityId, sessionId);
    const existing = this.generations.get(key);
    if (existing) {
      return Promise.resolve({
        status: "ready",
        toolCount: existing.tools.length,
        resourceCount: existing.resources.length,
      });
    }
    const cachedReason = this.negativeCache.get(key);
    if (cachedReason !== undefined) {
      return Promise.resolve({
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: cachedReason,
      });
    }
    const inFlight = this.inFlightDiscoveries.get(key);
    if (inFlight) {
      return inFlight;
    }

    const run = this.performDiscovery(activityId, sessionId, epochAtStart)
      .catch((err): BridgeOpenSummary => {
        const reason =
          err instanceof McpBridgeError
            ? err.code
            : isSessionUnavailableError(err)
              ? "SESSION_UNAVAILABLE"
              : "NOT_MCP_APP";
        if (
          !this.closed &&
          (this.activityTeardownEpoch.get(activityId) ?? 0) === epochAtStart
        ) {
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
        this.inFlightDiscoveries.delete(key);
      });

    this.inFlightDiscoveries.set(key, run);
    return run;
  }

  private async performDiscovery(
    activityId: string,
    sessionId: string,
    epochAtStart: number,
  ): Promise<BridgeOpenSummary> {
    const deadlineMs = Date.now() + this.discoveryTimeoutMs;
    const remainingMs = (): number => {
      const rem = deadlineMs - Date.now();
      if (rem <= 0) {
        throw new McpBridgeError(
          "DISCOVERY_TIMEOUT",
          `MCP discovery for activity "${activityId}" exceeded ${String(this.discoveryTimeoutMs)}ms.`,
        );
      }
      return rem;
    };

    const sendRpc = async (
      method: string,
      params?: Record<string, unknown>,
    ): Promise<{
      result?: unknown;
      error?: { code: number; message: string };
    }> => {
      const payload = encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: this.nextRpcId(),
        method,
        ...(params !== undefined ? { params } : {}),
      });
      const responsePayload = await this.client.activityRequest({
        activityId,
        expectedSessionId: sessionId,
        payload,
        timeoutMilliseconds: remainingMs(),
      });
      const rpc = decodePayloadToJsonRpc(responsePayload);
      return {
        ...(rpc.result !== undefined ? { result: rpc.result } : {}),
        ...(rpc.error !== undefined ? { error: rpc.error } : {}),
      };
    };

    // 1. initialize
    const initResp = await sendRpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "ipab-mcp-bridge", version: "0.1.0" },
    });
    if (
      initResp.error ||
      typeof initResp.result !== "object" ||
      initResp.result === null
    ) {
      throw new McpBridgeError(
        "NOT_MCP_APP",
        initResp.error?.message ??
          "Downstream initialize did not return a valid MCP result.",
      );
    }

    // 2. notifications/initialized
    await this.client.activityNotify({
      activityId,
      expectedSessionId: sessionId,
      payload: encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });

    // 3. Paginated tools/list
    const rawTools = await this.fetchPaginatedList<Tool>(
      sendRpc,
      "tools/list",
      "tools",
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { name?: unknown }).name === "string"
          ? (item as { name: string }).name
          : null,
    );

    // 4. Paginated resources/list (filter to ui:// resources)
    const allRawResources = await this.fetchPaginatedList<Resource>(
      sendRpc,
      "resources/list",
      "resources",
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { uri?: unknown }).uri === "string"
          ? (item as { uri: string }).uri
          : null,
    );
    const rawUiResources = allRawResources.filter((r) =>
      r.uri.startsWith("ui://"),
    );

    if (
      this.closed ||
      (this.activityTeardownEpoch.get(activityId) ?? 0) !== epochAtStart
    ) {
      return {
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "SESSION_UNAVAILABLE",
      };
    }

    const token = generateBridgeToken();
    const rawToExposedResource = new Map<string, string>();
    const exposedToRawResource = new Map<string, string>();
    const exposedResources: Resource[] = [];

    for (let i = 0; i < rawUiResources.length; i += 1) {
      const rawRes = rawUiResources[i]!;
      const exposedUri = buildExposedResourceUri(token, i);
      rawToExposedResource.set(rawRes.uri, exposedUri);
      exposedToRawResource.set(exposedUri, rawRes.uri);
      exposedResources.push({
        ...rawRes,
        uri: exposedUri,
      });
    }

    const rawToExposedTool = new Map<string, string>();
    const exposedToRawTool = new Map<string, string>();
    const exposedTools: Tool[] = [];

    for (let i = 0; i < rawTools.length; i += 1) {
      const rawTool = rawTools[i]!;
      const exposedName = buildExposedToolName(token, i, rawTool.name);
      rawToExposedTool.set(rawTool.name, exposedName);
      exposedToRawTool.set(exposedName, rawTool.name);
      const rewritten = rewriteToolMeta(rawTool, rawToExposedResource);
      exposedTools.push({
        ...rewritten,
        name: exposedName,
      });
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
      exposedToRawResource,
      rawToExposedResource,
    });
    this.negativeCache.delete(key);

    return {
      status: "ready",
      toolCount: exposedTools.length,
      resourceCount: exposedResources.length,
    };
  }

  private async fetchPaginatedList<T>(
    sendRpc: (
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<{
      result?: unknown;
      error?: { code: number; message: string };
    }>,
    method: string,
    arrayField: string,
    extractKey: (item: unknown) => string | null,
  ): Promise<T[]> {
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
          return [];
        }
        throw new McpBridgeError(
          "DOWNSTREAM_RPC_ERROR",
          `Downstream ${method} failed: ${resp.error.message}`,
          resp.error.code,
        );
      }
      if (typeof resp.result !== "object" || resp.result === null) {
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
        const entryKey = extractKey(entry);
        if (!entryKey) {
          throw new McpBridgeError(
            "DOWNSTREAM_PROTOCOL_ERROR",
            `Downstream ${method} returned an invalid item.`,
          );
        }
        if (seenKeys.has(entryKey)) {
          throw new McpBridgeError(
            "DOWNSTREAM_PROTOCOL_ERROR",
            `Downstream ${method} returned duplicate entry "${entryKey}".`,
          );
        }
        seenKeys.add(entryKey);
        items.push(entry as T);
      }

      const nextCursor = record.nextCursor;
      if (
        nextCursor === undefined ||
        nextCursor === null ||
        nextCursor === ""
      ) {
        return items;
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
      for (const res of gen.resources) {
        const rawResourceUri = gen.exposedToRawResource.get(res.uri);
        if (rawResourceUri !== undefined) {
          nextResourceIndex.set(res.uri, {
            generation: gen,
            rawResourceUri,
            mimeType: res.mimeType,
          });
        }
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

  async callBridgedTool(
    exposedName: string,
    args: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    const target = this.exposedToolIndex.get(exposedName);
    if (!target) {
      return makeToolError(
        "SESSION_UNAVAILABLE",
        `Bridged tool "${exposedName}" is no longer available (session ended or unknown).`,
      );
    }

    const { generation, rawToolName } = target;
    let payload;
    try {
      payload = encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: this.nextRpcId(),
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

    try {
      const responsePayload = await this.client.activityRequest({
        activityId: generation.activityId,
        expectedSessionId: generation.sessionId,
        payload,
        timeoutMilliseconds: this.requestTimeoutMs,
      });
      const rpc = decodePayloadToJsonRpc(responsePayload);
      if (rpc.error) {
        return makeToolError(
          "DOWNSTREAM_RPC_ERROR",
          rpc.error.message || "Downstream tool call returned an RPC error.",
        );
      }
      if (
        typeof rpc.result !== "object" ||
        rpc.result === null ||
        Array.isArray(rpc.result)
      ) {
        return makeToolError(
          "DOWNSTREAM_PROTOCOL_ERROR",
          "Downstream tools/call returned an invalid result object.",
        );
      }
      return rpc.result as CallToolResult;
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
    }
  }

  async readBridgedResource(exposedUri: string): Promise<ReadResourceResult> {
    const target = this.exposedResourceIndex.get(exposedUri);
    if (!target) {
      throw new McpError(
        -32002,
        `SESSION_UNAVAILABLE: Bridged resource "${exposedUri}" is no longer available.`,
      );
    }

    const { generation, rawResourceUri, mimeType } = target;
    let payload;
    try {
      payload = encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: this.nextRpcId(),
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

    try {
      const responsePayload = await this.client.activityRequest({
        activityId: generation.activityId,
        expectedSessionId: generation.sessionId,
        payload,
        timeoutMilliseconds: this.requestTimeoutMs,
      });
      const rpc = decodePayloadToJsonRpc(responsePayload);
      if (rpc.error) {
        throw new McpError(
          rpc.error.code === -32002 ? -32002 : ErrorCode.InternalError,
          rpc.error.message ||
            "Downstream resources/read returned an RPC error.",
        );
      }
      if (
        typeof rpc.result !== "object" ||
        rpc.result === null ||
        !Array.isArray((rpc.result as { contents?: unknown }).contents)
      ) {
        throw new McpError(
          ErrorCode.InternalError,
          "Downstream resources/read returned an invalid contents array.",
        );
      }

      const rawResult = rpc.result as ReadResourceResult;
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
              rawToExposedTool: generation.rawToExposedTool,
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
    }
  }
}
