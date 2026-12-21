import { randomBytes } from "node:crypto";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import type { EmbedSessionManager } from "../daemon-embed-session.js";
import { MCP_APPS_MIME_TYPE } from "../daemon-mcp-shell.js";
import {
  DEFAULT_APP_ASSET_ROOT,
  normalizeAssetRootPath,
  normalizeRelativeAssetPath,
  STATIC_ASSET_ROUTE_PREFIX,
} from "../daemon-static-assets.js";
import type { SessionStaticContentRegistry } from "../daemon-static-content.js";
import { validateOfflineViewMeta } from "./mcp-downstream.js";
import {
  SessionRegistryError,
  canonicalizeCid,
  isRecord,
  isSessionTerminal,
  withTimeout,
  type DownstreamMcpClient,
  type InternalSession,
  type ReadAssetBundleFileResult,
  type SessionFetchViewResult,
  type SessionRunHost,
  type SessionViewResult,
  type VerifiedViewGrant,
} from "./types.js";

export interface SessionAssetsHost {
  readonly sessions: Map<string, InternalSession>;
  readonly runHost: SessionRunHost | undefined;
  readonly embedManager: EmbedSessionManager;
  readonly staticContentRegistry: SessionStaticContentRegistry;
  readonly downstreamTimeoutMs: number;
  readonly maxInlineAssetViewBytes: number;
  readonly maxInlineAssetTotalBytes: number;
  readonly getDaemonPortFn: (() => number | null) | undefined;
  lookupSession(idOrRunId: string): InternalSession | undefined;
  requireSession(id: string): InternalSession;
  getPreferredViewUri(id: string): string | null;
  isSessionEmbedCapable(sessionId: string): boolean;
  isRunPreviewCapable?: (runId: string, appCid: string) => boolean;
  activateSession(session: InternalSession): boolean;
  promoteEphemeralSession(sessionId: string): void;
  emitSessionState(session: InternalSession): void;
  persist(): Promise<void>;
  nowMs(): number;
  touchSessionViewport(sessionId: string, viewportId: string): void;
  ensureDownstreamConnected(
    session: InternalSession,
  ): Promise<DownstreamMcpClient>;
}

export class SessionAssetsAndViewsService {
  private readonly viewGrants = new Map<
    string,
    {
      sessionId: string;
      runId: string;
      viewUri: string;
      path: string;
      embedId?: string;
      allowPreviewImages: boolean;
      staticSessionToken?: string;
      staticModesKey?: string;
      expires: number;
    }
  >();

  constructor(private readonly ctx: SessionAssetsHost) {}

  private isSessionPreviewCapable(
    session: InternalSession | undefined,
    embedId?: string,
  ): boolean {
    return (
      embedId === undefined &&
      session !== undefined &&
      (session.status === "active" || session.status === "detached") &&
      typeof session.runId === "string" &&
      session.runId.length > 0 &&
      session.runId === session.sessionId &&
      typeof session.appCid === "string" &&
      session.appCid.length > 0 &&
      canonicalizeCid(session.appCid) !== null &&
      this.ctx.isRunPreviewCapable?.(session.runId, session.appCid) === true
    );
  }

  resetSessionAssetBundles(session: InternalSession): void {
    this.revokeViewGrants(session.sessionId);
    session.assetsBundleCids = [];
    session.primaryAssetsBundleCid = null;
    session.resolvedAssetBundles.clear();
    session.inlineAssetViews.clear();
    session.assetsBundleResolvedRoots.clear();
    session.assetsBundleResolvedForAppCid = null;
  }

  getRequiredAssetRoots(session: InternalSession): string[] {
    if (session.views.length === 0) {
      return [DEFAULT_APP_ASSET_ROOT];
    }
    const roots = new Set<string>();
    for (const view of session.views) {
      if (session.invalidAssetRootViewUris.has(view.uri)) {
        continue;
      }
      const root =
        view.assetRoot !== undefined
          ? normalizeAssetRootPath(view.assetRoot)
          : DEFAULT_APP_ASSET_ROOT;
      if (root !== null) {
        roots.add(root);
      }
    }
    return [...roots];
  }

  syncSessionAssetBundleSummary(
    session: InternalSession,
    requiredRoots: readonly string[],
  ): void {
    const uniqueCids: string[] = [];
    const seen = new Set<string>();
    for (const root of requiredRoots) {
      const bundle = session.resolvedAssetBundles.get(root);
      if (bundle && !seen.has(bundle.assetsBundleCid)) {
        seen.add(bundle.assetsBundleCid);
        uniqueCids.push(bundle.assetsBundleCid);
      }
    }
    session.assetsBundleCids = uniqueCids;

    const preferredUri = this.ctx.getPreferredViewUri(session.sessionId);
    const preferredView = preferredUri
      ? session.views.find((v) => v.uri === preferredUri)
      : session.views[0];
    const preferredRoot =
      preferredView && !session.invalidAssetRootViewUris.has(preferredView.uri)
        ? (preferredView.assetRoot ?? DEFAULT_APP_ASSET_ROOT)
        : DEFAULT_APP_ASSET_ROOT;
    session.primaryAssetsBundleCid =
      session.resolvedAssetBundles.get(preferredRoot)?.assetsBundleCid ??
      session.resolvedAssetBundles.get(DEFAULT_APP_ASSET_ROOT)
        ?.assetsBundleCid ??
      uniqueCids[0] ??
      null;
  }

  async ensureAppAssetsBundleResolved(session: InternalSession): Promise<void> {
    if (!this.ctx.runHost?.resolveAppAssetsBundle) return;

    for (;;) {
      if (isSessionTerminal(session.status)) {
        this.resetSessionAssetBundles(session);
        return;
      }

      const appCidToResolve = session.appCid;
      if (!appCidToResolve) {
        this.resetSessionAssetBundles(session);
        return;
      }

      if (
        session.assetsBundleResolvedForAppCid !== null &&
        session.assetsBundleResolvedForAppCid !== appCidToResolve
      ) {
        this.resetSessionAssetBundles(session);
      }

      const requiredRoots = this.getRequiredAssetRoots(session);
      const missingRoots = requiredRoots.filter(
        (root) => !session.assetsBundleResolvedRoots.has(root),
      );

      if (missingRoots.length === 0) {
        session.assetsBundleResolvedForAppCid = appCidToResolve;
        this.syncSessionAssetBundleSummary(session, requiredRoots);
        return;
      }

      const resolveKey = `${appCidToResolve}::${missingRoots.join(",")}`;
      if (
        session.assetsBundleResolvePromise &&
        session.assetsBundleResolvingKey === resolveKey
      ) {
        try {
          await session.assetsBundleResolvePromise;
        } catch {
          return;
        }
        if (
          session.appCid === appCidToResolve &&
          !isSessionTerminal(session.status)
        ) {
          const updatedRoots = this.getRequiredAssetRoots(session);
          const stillMissing = updatedRoots.filter(
            (root) => !session.assetsBundleResolvedRoots.has(root),
          );
          if (stillMissing.length === 0) {
            this.syncSessionAssetBundleSummary(session, updatedRoots);
            return;
          }
        }
        continue;
      }

      if (session.assetsBundleResolvePromise) {
        try {
          await session.assetsBundleResolvePromise;
        } catch {
          // Re-evaluate after previous in-flight resolution finishes.
        }
        continue;
      }

      const runHost = this.ctx.runHost;
      const rootsToFetch = [...missingRoots];
      const task = (async (): Promise<void> => {
        const results = await Promise.all(
          rootsToFetch.map(async (root) => {
            const resolved = await runHost.resolveAppAssetsBundle!(
              appCidToResolve,
              root,
            );
            return { root, resolved };
          }),
        );
        if (
          session.appCid !== appCidToResolve ||
          isSessionTerminal(session.status)
        ) {
          if (isSessionTerminal(session.status)) {
            this.resetSessionAssetBundles(session);
          }
          return;
        }
        session.assetsBundleResolvedForAppCid = appCidToResolve;
        for (const { root, resolved } of results) {
          session.assetsBundleResolvedRoots.add(root);
          if (!resolved) {
            session.resolvedAssetBundles.delete(root);
            continue;
          }
          const canonical = canonicalizeCid(resolved.assetsBundleCid);
          if (!canonical) {
            session.resolvedAssetBundles.delete(root);
            continue;
          }
          session.resolvedAssetBundles.set(root, {
            assetsBundleCid: canonical,
            htmlEntries: [...resolved.htmlEntries],
          });
        }
        const currentRequired = this.getRequiredAssetRoots(session);
        this.syncSessionAssetBundleSummary(session, currentRequired);
      })();

      session.assetsBundleResolvePromise = task;
      session.assetsBundleResolvingKey = resolveKey;

      try {
        await task;
      } catch {
        return;
      } finally {
        if (session.assetsBundleResolvePromise === task) {
          session.assetsBundleResolvePromise = undefined;
          session.assetsBundleResolvingKey = null;
        }
      }

      if (
        session.appCid === appCidToResolve &&
        !isSessionTerminal(session.status)
      ) {
        const updatedRoots = this.getRequiredAssetRoots(session);
        const stillMissing = updatedRoots.filter(
          (root) => !session.assetsBundleResolvedRoots.has(root),
        );
        if (stillMissing.length === 0) {
          this.syncSessionAssetBundleSummary(session, updatedRoots);
          return;
        }
      }
    }
  }

  hasActiveAssetBundleCid(cid: string): boolean {
    const canonical = canonicalizeCid(cid);
    if (!canonical) return false;
    for (const s of this.ctx.sessions.values()) {
      if (s.status !== "active" && s.status !== "detached") continue;
      if (s.assetsBundleCids.includes(canonical)) {
        return true;
      }
      for (const inline of s.inlineAssetViews.values()) {
        if (inline.cid === canonical) return true;
      }
    }
    return false;
  }

  revokeViewGrants(sessionId: string, embedId?: string): void {
    for (const [key, g] of this.viewGrants) {
      if (g.sessionId === sessionId && (!embedId || g.embedId === embedId))
        this.viewGrants.delete(key);
    }
  }

  revokePreviewViewGrants(): void {
    for (const [key, g] of this.viewGrants) {
      if (g.allowPreviewImages) {
        this.viewGrants.delete(key);
      }
    }
  }

  renewViewGrantsForEmbed(
    sessionId: string,
    embedId: string,
    expiresAtMs: number,
  ): void {
    for (const g of this.viewGrants.values()) {
      if (
        g.sessionId === sessionId &&
        g.embedId === embedId &&
        expiresAtMs > g.expires
      ) {
        g.expires = expiresAtMs;
      }
    }
  }

  sweepExpiredViewGrants(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, g] of this.viewGrants) {
      if (g.expires <= nowMs) {
        this.viewGrants.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  resolveViewGrant(key: string, path: string): VerifiedViewGrant | null {
    const g = this.viewGrants.get(key);
    if (!g || g.path !== path) return null;
    const nowMs = Date.now();
    const s = this.ctx.sessions.get(g.sessionId);
    const att = g.embedId ? s?.embeddedViewports.get(g.embedId) : undefined;
    if (
      !s ||
      s.runId !== g.runId ||
      g.expires <= nowMs ||
      (g.embedId &&
        (att?.viewUri !== g.viewUri ||
          att.surfaceToken.kind !== "scoped-token" ||
          att.surfaceToken.expiresAtMs <= nowMs)) ||
      !s.views.some((view) => view.uri === g.viewUri) ||
      this.assetEntryPath(g.sessionId, g.viewUri) !== path
    ) {
      this.viewGrants.delete(key);
      return null;
    }
    const allowEmbedFrames = this.ctx.isSessionEmbedCapable(g.sessionId);
    const allowPreviewImages = this.isSessionPreviewCapable(s, g.embedId);
    const staticGrant = this.ctx.staticContentRegistry.getSessionGrantInfo(
      g.sessionId,
    );
    if (!allowEmbedFrames && !staticGrant && !allowPreviewImages) {
      this.viewGrants.delete(key);
      return null;
    }
    if (
      g.allowPreviewImages !== allowPreviewImages ||
      (g.staticSessionToken ?? undefined) !==
        (staticGrant?.sessionToken ?? undefined) ||
      (g.staticModesKey ?? "") !== (staticGrant?.modesKey ?? "")
    ) {
      this.viewGrants.delete(key);
      return null;
    }
    // Slide viewGrant TTL on valid access in lockstep with embedToken's sliding window.
    const slidingExpires =
      nowMs + this.ctx.embedManager.limits.surfaceTokenTtlMs;
    const embedExpires =
      att?.surfaceToken.kind === "scoped-token"
        ? att.surfaceToken.expiresAtMs
        : 0;
    g.expires = Math.max(g.expires, slidingExpires, embedExpires);
    return {
      allowEmbedFrames,
      allowPreviewImages,
      ...(staticGrant?.assetsPrefix !== undefined
        ? { staticAssetsPrefix: staticGrant.assetsPrefix }
        : {}),
      ...(staticGrant?.documentPrefix !== undefined
        ? { staticDocumentPrefix: staticGrant.documentPrefix }
        : {}),
    };
  }

  verifyViewGrant(key: string, path: string): boolean {
    return this.resolveViewGrant(key, path) !== null;
  }

  async registerInlineAssetHtml(
    sessionId: string,
    viewUri: string,
    html: string,
  ): Promise<string> {
    const session = this.ctx.requireSession(sessionId);
    const bytes = new TextEncoder().encode(html);
    if (bytes.byteLength > this.ctx.maxInlineAssetViewBytes) {
      throw new SessionRegistryError(
        "INLINE_ASSET_TOO_LARGE",
        `Inline UI HTML view "${viewUri}" (${String(bytes.byteLength)} bytes) exceeds per-view limit of ${String(this.ctx.maxInlineAssetViewBytes)} bytes.`,
        {
          sessionId: session.sessionId,
          viewUri,
          byteLength: bytes.byteLength,
          maxBytes: this.ctx.maxInlineAssetViewBytes,
        },
      );
    }
    const previous = session.inlineAssetViews.get(viewUri);
    let existingTotal = 0;
    for (const [uri, entry] of session.inlineAssetViews) {
      if (uri !== viewUri) {
        existingTotal += entry.bytes.byteLength;
      }
    }
    if (existingTotal + bytes.byteLength > this.ctx.maxInlineAssetTotalBytes) {
      throw new SessionRegistryError(
        "INLINE_ASSET_TOO_LARGE",
        `Session "${session.sessionId}" inline UI HTML views (${String(existingTotal + bytes.byteLength)} bytes) exceed per-session limit of ${String(this.ctx.maxInlineAssetTotalBytes)} bytes.`,
        {
          sessionId: session.sessionId,
          viewUri,
          totalBytes: existingTotal + bytes.byteLength,
          maxTotalBytes: this.ctx.maxInlineAssetTotalBytes,
        },
      );
    }
    const digest = await sha256.digest(bytes);
    const cid = CID.createV1(0x55, digest).toString();
    if (previous && previous.cid !== cid) {
      for (const [key, grant] of this.viewGrants) {
        if (grant.sessionId === session.sessionId && grant.viewUri === viewUri)
          this.viewGrants.delete(key);
      }
    }
    session.inlineAssetViews.set(viewUri, { cid, bytes });
    if (previous && previous.cid !== cid)
      session.assetsBundleCids = session.assetsBundleCids.filter(
        (asset) => asset !== previous.cid,
      );
    if (!session.assetsBundleCids.includes(cid)) {
      session.assetsBundleCids.push(cid);
    }
    return cid;
  }

  async readActiveAssetBundleFile(
    cid: string,
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<ReadAssetBundleFileResult> {
    const canonical = canonicalizeCid(cid);
    if (!canonical || !this.hasActiveAssetBundleCid(canonical)) {
      return { kind: "not-found" };
    }
    for (const s of this.ctx.sessions.values()) {
      if (s.status !== "active" && s.status !== "detached") continue;
      for (const inline of s.inlineAssetViews.values()) {
        if (inline.cid !== canonical) continue;
        if (relativePath !== "index.html") {
          return { kind: "not-found" };
        }
        if (
          options?.maxBytes !== undefined &&
          inline.bytes.byteLength > options.maxBytes
        ) {
          return { kind: "too-large", maxBytes: options.maxBytes };
        }
        return { kind: "file", bytes: inline.bytes };
      }
    }
    if (!this.ctx.runHost?.readAssetBundleFile) {
      return { kind: "not-found" };
    }
    return await this.ctx.runHost.readAssetBundleFile(
      canonical,
      relativePath,
      options,
    );
  }

  resolveViewFramePath(
    sessionId: string,
    viewUri?: string,
    embedId?: string | null,
  ): string | null {
    const uri = viewUri ?? this.ctx.getPreferredViewUri(sessionId);
    const path = this.assetEntryPath(sessionId, uri ?? undefined);
    const s = this.ctx.lookupSession(sessionId);
    const allowEmbedFrames = s
      ? this.ctx.isSessionEmbedCapable(s.sessionId)
      : false;
    const allowPreviewImages =
      embedId === null ? false : this.isSessionPreviewCapable(s, embedId);
    const staticGrant = s
      ? this.ctx.staticContentRegistry.getSessionGrantInfo(s.sessionId)
      : null;
    if (
      !path ||
      !uri ||
      !s?.runId ||
      (!allowEmbedFrames && !staticGrant && !allowPreviewImages) ||
      embedId === null ||
      !s.views.some((view) => view.uri === uri) ||
      !/\.html?$/i.test(path)
    )
      return path;
    if (embedId && s.embeddedViewports.get(embedId)?.viewUri !== uri)
      return null;
    const staticSessionToken = staticGrant?.sessionToken;
    const staticModesKey = staticGrant?.modesKey ?? "";
    const nowMs = Date.now();
    const att = embedId ? s.embeddedViewports.get(embedId) : undefined;
    const embedExpires =
      att?.surfaceToken.kind === "scoped-token"
        ? att.surfaceToken.expiresAtMs
        : 0;
    const nextExpires = Math.max(
      nowMs + this.ctx.embedManager.limits.surfaceTokenTtlMs,
      embedExpires,
    );
    let reusedKey: string | null = null;
    for (const [key, g] of this.viewGrants) {
      if (g.expires <= nowMs) {
        this.viewGrants.delete(key);
        continue;
      }
      if (
        g.sessionId === s.sessionId &&
        g.viewUri === uri &&
        g.embedId === embedId
      ) {
        if (
          reusedKey === null &&
          g.runId === s.runId &&
          g.path === path &&
          g.allowPreviewImages === allowPreviewImages &&
          (g.staticSessionToken ?? undefined) === staticSessionToken &&
          (g.staticModesKey ?? "") === staticModesKey
        ) {
          g.expires = Math.max(g.expires, nextExpires);
          reusedKey = key;
        } else {
          this.viewGrants.delete(key);
        }
      }
    }
    if (reusedKey !== null) {
      return `${path}?viewGrant=${reusedKey}`;
    }
    const key = randomBytes(24).toString("base64url");
    this.viewGrants.set(key, {
      sessionId: s.sessionId,
      runId: s.runId,
      viewUri: uri,
      path,
      ...(embedId ? { embedId } : {}),
      allowPreviewImages,
      ...(staticSessionToken !== undefined ? { staticSessionToken } : {}),
      ...(staticModesKey.length > 0 ? { staticModesKey } : {}),
      expires: nextExpires,
    });
    return `${path}?viewGrant=${key}`;
  }

  assetEntryPath(sessionId: string, viewUri?: string): string | null {
    const session = this.ctx.lookupSession(sessionId);
    if (!session) return null;
    if (session.status !== "active" && session.status !== "detached") {
      return null;
    }

    const effectiveViewUri =
      viewUri ?? this.ctx.getPreferredViewUri(session.sessionId);
    const view = effectiveViewUri
      ? session.views.find((v) => v.uri === effectiveViewUri)
      : undefined;

    if (view && session.invalidAssetRootViewUris.has(view.uri)) {
      return null;
    }

    const effectiveRoot =
      view?.assetRoot !== undefined
        ? normalizeAssetRootPath(view.assetRoot)
        : DEFAULT_APP_ASSET_ROOT;
    if (effectiveRoot) {
      const resolvedBundle = session.resolvedAssetBundles.get(effectiveRoot);
      if (resolvedBundle) {
        let entryPath: string | null = null;
        if (view?.assetEntry !== undefined) {
          entryPath = normalizeRelativeAssetPath(view.assetEntry);
          if (entryPath !== null) {
            const rootPrefix = `${effectiveRoot}/`;
            if (entryPath.startsWith(rootPrefix)) {
              entryPath = entryPath.slice(rootPrefix.length);
            } else if (entryPath.startsWith("resources/")) {
              entryPath = null;
            }
          }
        }
        if (entryPath === null && session.views.length <= 1) {
          if (resolvedBundle.htmlEntries.includes("index.html")) {
            entryPath = "index.html";
          } else if (resolvedBundle.htmlEntries.length === 1) {
            entryPath = normalizeRelativeAssetPath(
              resolvedBundle.htmlEntries[0],
            );
          }
        }
        if (entryPath !== null) {
          const encodedEntry = entryPath
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/");
          return `${STATIC_ASSET_ROUTE_PREFIX}${encodeURIComponent(resolvedBundle.assetsBundleCid)}/${encodedEntry}`;
        }
      }
    }

    if (effectiveViewUri) {
      const inline = session.inlineAssetViews.get(effectiveViewUri);
      if (inline) {
        return `${STATIC_ASSET_ROUTE_PREFIX}${encodeURIComponent(inline.cid)}/index.html`;
      }
    }

    return null;
  }

  resolveViewFrameUrl(sessionId: string, viewUri?: string): string | null {
    const framePath = this.resolveViewFramePath(sessionId, viewUri);
    if (!framePath) return null;
    const port = this.ctx.getDaemonPortFn?.() ?? null;
    if (!port || port <= 0) return null;
    return `http://127.0.0.1:${String(port)}${framePath}`;
  }

  async viewSession(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionViewResult> {
    const session = this.ctx.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot be viewed.`,
        { sessionId, status: session.status },
      );
    }
    this.ctx.promoteEphemeralSession(sessionId);
    if ((session.mcpUrl || session.channelEndpoint) && !session.toolsLoaded) {
      await this.ctx.ensureDownstreamConnected(session);
    }
    let resolvedViewUri = viewUri ?? session.viewUri;
    if (viewUri !== undefined) {
      const matched = session.views.find((v) => v.uri === viewUri);
      if (!matched) {
        throw new SessionRegistryError(
          "VIEW_NOT_FOUND",
          `View "${viewUri}" not found in session "${sessionId}". Available views: ${session.views.map((v) => v.uri).join(", ") || "(none)"}.`,
          {
            sessionId,
            viewUri,
            availableViews: session.views.map((v) => v.uri),
          },
        );
      }
      resolvedViewUri = matched.uri;
    }

    let changed = false;
    const now = this.ctx.nowMs();
    if (viewportId) {
      session.attachedViewports.set(viewportId, now);
      session.hasEverAttachedClient = true;
      session.lifecycleEpoch += 1;
    }
    if (this.ctx.activateSession(session)) {
      changed = true;
    }
    session.updatedAt = new Date(now).toISOString();
    if (changed) {
      await this.ctx.persist();
      this.ctx.emitSessionState(session);
    }

    await this.ensureAppAssetsBundleResolved(session);
    const frameUrl = this.resolveViewFrameUrl(
      session.sessionId,
      resolvedViewUri ?? undefined,
    );
    const summary = `Session ${session.sessionId} (${session.mode}, ${session.status})${session.webUrl ? ` — Web UI: ${session.webUrl}` : ""}`;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      status: session.status,
      webUrl: session.webUrl,
      viewUri: resolvedViewUri,
      ...(frameUrl ? { frameUrl } : {}),
      summary,
    };
  }

  async fetchViewHtml(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionFetchViewResult> {
    const session = this.ctx.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot serve UI views.`,
        { sessionId, status: session.status },
      );
    }
    if (viewportId) {
      this.ctx.touchSessionViewport(sessionId, viewportId);
    } else {
      session.lastActivityAt = this.ctx.nowMs();
    }
    const client = await this.ctx.ensureDownstreamConnected(session);
    const resolvedUri = viewUri ?? session.viewUri ?? session.views[0]?.uri;
    if (!resolvedUri) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `Session "${sessionId}" does not expose any MCP App UI view.`,
        { sessionId },
      );
    }
    if (
      viewUri !== undefined &&
      !session.views.some((v) => v.uri === viewUri)
    ) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `View "${viewUri}" is not declared by session "${sessionId}". Available views: ${session.views.map((v) => v.uri).join(", ") || "(none)"}.`,
        {
          sessionId,
          viewUri,
          availableViews: session.views.map((v) => v.uri),
        },
      );
    }

    const result = await withTimeout(
      (signal) =>
        client.readResource(
          { uri: resolvedUri },
          { signal, timeoutMs: this.ctx.downstreamTimeoutMs },
        ),
      this.ctx.downstreamTimeoutMs,
      `Fetching view ${resolvedUri} for session ${sessionId}`,
    );

    const htmlEntry =
      result.contents.find(
        (item) =>
          "text" in item &&
          typeof item.text === "string" &&
          typeof item.mimeType === "string" &&
          item.mimeType.toLowerCase().startsWith("text/html"),
      ) ??
      result.contents.find(
        (item) => "text" in item && typeof item.text === "string",
      );

    if (
      !htmlEntry ||
      !("text" in htmlEntry) ||
      typeof htmlEntry.text !== "string"
    ) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `View "${resolvedUri}" in session "${sessionId}" returned no HTML text content.`,
        { sessionId, viewUri: resolvedUri },
      );
    }

    const entryMeta =
      "_meta" in htmlEntry && isRecord(htmlEntry._meta)
        ? htmlEntry._meta
        : undefined;
    const resultMeta =
      "_meta" in result && isRecord(result._meta) ? result._meta : undefined;
    const meta =
      resultMeta || entryMeta
        ? { ...(resultMeta ?? {}), ...(entryMeta ?? {}) }
        : undefined;

    validateOfflineViewMeta(sessionId, resolvedUri, meta);

    const uiMeta = meta && isRecord(meta.ui) ? meta.ui : undefined;
    const rawAssetEntry = uiMeta?.assetEntry;
    const normalizedAssetEntry = normalizeRelativeAssetPath(rawAssetEntry);
    const rawAssetRoot = uiMeta?.assetRoot;
    const normalizedAssetRoot = normalizeAssetRootPath(rawAssetRoot);
    if (rawAssetRoot !== undefined && normalizedAssetRoot === null) {
      session.invalidAssetRootViewUris.add(resolvedUri);
    }
    if (normalizedAssetEntry !== null || normalizedAssetRoot !== null) {
      const idx = session.views.findIndex((v) => v.uri === resolvedUri);
      if (idx >= 0) {
        const existing = session.views[idx]!;
        const nextAssetEntry =
          existing.assetEntry === undefined && normalizedAssetEntry !== null
            ? normalizedAssetEntry
            : existing.assetEntry;
        const nextAssetRoot =
          existing.assetRoot === undefined && normalizedAssetRoot !== null
            ? normalizedAssetRoot
            : existing.assetRoot;
        if (
          nextAssetEntry !== existing.assetEntry ||
          nextAssetRoot !== existing.assetRoot
        ) {
          session.views[idx] = {
            ...existing,
            ...(nextAssetRoot !== undefined
              ? { assetRoot: nextAssetRoot }
              : {}),
            ...(nextAssetEntry !== undefined
              ? { assetEntry: nextAssetEntry }
              : {}),
          };
        }
      }
    }

    await this.ensureAppAssetsBundleResolved(session);
    if (
      this.ctx.isSessionEmbedCapable(sessionId) &&
      !session.invalidAssetRootViewUris.has(resolvedUri) &&
      (session.inlineAssetViews.has(resolvedUri) ||
        !this.assetEntryPath(sessionId, resolvedUri))
    ) {
      await this.registerInlineAssetHtml(
        sessionId,
        resolvedUri,
        htmlEntry.text,
      );
    }
    const frameUrl = this.resolveViewFrameUrl(sessionId, resolvedUri);

    return {
      sessionId,
      viewUri: resolvedUri,
      webUrl: session.webUrl,
      ...(frameUrl ? { frameUrl } : {}),
      mimeType: htmlEntry.mimeType ?? MCP_APPS_MIME_TYPE,
      html: htmlEntry.text,
      ...(meta !== undefined ? { meta } : {}),
    };
  }

  async readSessionResource(
    sessionId: string,
    uri: string,
    viewportId?: string,
  ): Promise<ReadResourceResult> {
    const session = this.ctx.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot read resources.`,
        { sessionId, status: session.status },
      );
    }
    if (viewportId) {
      this.ctx.touchSessionViewport(sessionId, viewportId);
    } else {
      session.lastActivityAt = this.ctx.nowMs();
    }
    const client = await this.ctx.ensureDownstreamConnected(session);
    if (!session.declaredResources.has(uri)) {
      throw new SessionRegistryError(
        "RESOURCE_NOT_FOUND",
        `Resource "${uri}" is not declared by session "${sessionId}".`,
        {
          sessionId,
          uri,
          availableResources: [...session.declaredResources],
        },
      );
    }
    return await withTimeout(
      (signal) =>
        client.readResource(
          { uri },
          { signal, timeoutMs: this.ctx.downstreamTimeoutMs },
        ),
      this.ctx.downstreamTimeoutMs,
      `Reading resource ${uri} for session ${sessionId}`,
    );
  }
}
