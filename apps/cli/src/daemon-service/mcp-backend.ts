import { randomUUID } from "node:crypto";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { schemaAlias } from "../app-definition.js";
import {
  configKey,
  effectiveConfig,
  isLocalSwarm,
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  visibleConfig,
} from "../config.js";
import type { DaemonHubManager } from "../daemon-hub.js";
import type { DaemonMcpBackend } from "../daemon-mcp.js";
import { DAEMON_API_PREVIEW_SCOPE_ID } from "../daemon-preview-assets.js";
import {
  SessionRegistryError,
  type SessionDetail,
  type SessionRegistry,
  type SessionStatus,
} from "../daemon-session-registry.js";
import { HostError, syntax } from "../errors.js";
import type { HubSwarmEntry } from "../hub-store.js";
import { parseNameReference } from "../name-reference.js";
import type {
  SessionNoteHistoryParams,
  SessionNoteHistoryResponse,
  SetSessionNoteResult,
} from "../session-note.js";
import { getBundle, readBundleFiles } from "../get.js";
import { expectedFilesFromEntries, manageSkills } from "../skills.js";
import {
  listHubGlobalSkills,
  listHubTemplates,
  listHubTypeSkills,
  resolveHubTemplateSelector,
  resolveHubTypeSkill,
} from "./hub-catalog.js";
import type { RunRecord, State } from "../state.js";
import {
  accountProfile,
  inspectSwarmStatus,
  resolveReference,
  resolveTemplateSelector,
  swarmHeader,
  swarmMembers,
  swarmMeta,
  swarmSkills,
  swarmTemplates,
  swarmTypeSkill,
  swarmTypeSkills,
  type SwarmContext,
} from "../swarm.js";
import type {
  AppCompactSummary,
  AppInspectResult,
  AppsDirectoryListResult,
  BindingInspectResult,
  BindingsDirectoryListResult,
  SchemaSummary,
  TypeSkillSummary,
} from "../swarm-directory.js";
import {
  inspectBlockMetadata,
  isBinaryBuffer,
  readCatStream,
  type SwarmFsNodeKind,
  type SwarmFsStatResult,
} from "../swarm-fs-core.js";
import { templateOutputTree } from "../template-presentation.js";
import { inspectTemplate } from "../templates.js";
import { tryParseCid, type DaemonCardPreview } from "./helpers.js";

export interface DaemonMcpBackendHost {
  readonly stateDir: string;
  readonly startedAt: string;
  readonly env: NodeJS.ProcessEnv;
  readonly state: State;
  readonly hubManager: DaemonHubManager;
  readonly sessionRegistry: SessionRegistry;
  readonly diagnostic: ((text: string) => void) | undefined;
  readonly onSwarmChange: ((url?: string) => void) | undefined;
  rememberRuntimeSecret(value: string | undefined): void;
  getStore(): Promise<IpfsStore>;
  finishSwarmContext(ctx: SwarmContext): Promise<void>;
  withSwarmContext<T>(
    fn: (ctx: SwarmContext) => Promise<T>,
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean; includeSecrets?: boolean },
  ): Promise<T>;
  readDaemonCardPreview(
    cid: string,
    signal?: AbortSignal,
    scopeId?: string,
    hubEntry?: HubSwarmEntry,
  ): Promise<DaemonCardPreview>;
  resolveCidWithBuiltins(
    cid: CID,
    options?: { signal?: AbortSignal },
    store?: IpfsStore,
  ): Promise<Uint8Array>;
  handleStoreInspect(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmAppsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AppsDirectoryListResult>;
  handleSwarmAppsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AppInspectResult>;
  handleSwarmAppsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    readonly swarm: string;
    readonly name: string;
    readonly path: string;
    readonly cid: string;
    readonly updated: boolean;
    readonly app: AppCompactSummary;
  }>;
  handleSwarmAppsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    readonly swarm: string;
    readonly name: string;
    readonly path: string;
    readonly removedCid: string;
    readonly referencedByBindings: readonly string[];
    readonly warning: string | null;
  }>;
  handleSwarmBindingsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<BindingsDirectoryListResult>;
  handleSwarmBindingsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<BindingInspectResult>;
  handleBindingResolve(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    readonly target: string | null;
    readonly schemaCid: string;
    readonly appCid: string;
    readonly appName: string;
    readonly appTitle: string | null;
    readonly appDescription: string | null;
    readonly source: string;
    readonly schema: SchemaSummary;
    readonly defaultApp: AppCompactSummary | null;
    readonly candidateApps: readonly AppCompactSummary[];
    readonly skill: TypeSkillSummary | null;
    readonly metadataAvailable: boolean;
  }>;
  listUnifiedSessions(query?: {
    readonly all?: boolean;
    readonly includeArchived?: boolean;
    readonly includeCrashed?: boolean;
    readonly status?: SessionStatus;
    readonly app?: string;
    readonly since?: string;
    readonly until?: string;
    readonly limit?: number;
    readonly before?: string;
  }): {
    readonly sessionStatusVersion: 2;
    readonly sessions: readonly Record<string, unknown>[];
    readonly nextBefore: string | null;
  };
  setSessionNote(
    id: string,
    rawNote: unknown,
    rawExpectedNoteVersion: unknown,
  ): Promise<SetSessionNoteResult>;
  getSessionNoteHistory(
    id: string,
    params?: SessionNoteHistoryParams,
  ): SessionNoteHistoryResponse;
  inspectUnifiedSession(id: string): Promise<{
    readonly session: SessionDetail | Record<string, unknown>;
    readonly tools: readonly unknown[];
    readonly views: readonly unknown[];
    readonly run?: RunRecord;
  }>;
  resolveTargetSwarm(ref: string): Promise<
    | { readonly kind: "local"; readonly url: string }
    | {
        readonly kind: "hub";
        readonly entry: HubSwarmEntry;
        readonly url: string;
      }
    | { readonly kind: "legacy"; readonly url: string }
  >;
  resolveFsCat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<
    | {
        mode: "hub";
        bytes: Uint8Array;
        cid: string;
        kind: SwarmFsNodeKind;
        size: number;
        path: string;
        swarm: string;
        alias: string;
        offset: number;
        limit: number | undefined;
        raw: boolean;
        truncated: boolean;
        seq: number;
        headCid: string;
        entryFile?: string;
        title?: string;
        offline?: true;
      }
    | {
        mode: "local";
        ctx: SwarmContext;
        cid: string;
        kind: SwarmFsNodeKind;
        size: number;
        path: string;
        swarm: string | null;
        offset: number;
        limit: number | undefined;
        raw: boolean;
        entryFile?: string;
        title?: string;
      }
  >;
  handleSwarmFsLs(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmFsStat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmFsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<unknown>;
  handleSwarmFsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmSearch(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmGovernance(
    action: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleRunsList(body: Record<string, unknown>): unknown;
  resolveMcpSwarmRef(explicit?: string): string;
  resolveMcpSwarmUrl(explicit?: string): Promise<string>;
  resolveMcpCatalogSwarmUrl(explicit?: string): Promise<string>;
  defaultSwarmForMcpTarget(
    target: string | undefined,
    swarm: string | undefined,
    allowTrailingSlash: boolean,
  ): string | undefined;
  parseTargetUriOrPath(
    target?: string,
    swarm?: string,
    path?: string,
    options?: { readonly defaultToLocal?: boolean },
  ): Promise<{
    readonly swarmRef: string;
    readonly swarmUrl: string;
    readonly path: string;
    readonly targetLabel: string;
  }>;
}

export class DaemonMcpBackendFactory {
  constructor(private readonly ctx: DaemonMcpBackendHost) {}

  createMcpBackend(): DaemonMcpBackend {
    const noopDiagnostic = (text: string) => {
      this.ctx.diagnostic?.(text);
    };

    return {
      stateDir: this.ctx.stateDir,
      startedAt: this.ctx.startedAt,
      sessionRegistry: this.ctx.sessionRegistry,

      // ---- 1. Swarms ----
      swarmList: async () => {
        const hubSwarms = await this.ctx.hubManager.list();
        const swarms = [
          {
            alias: LOCAL_SWARM_ALIAS,
            cid: LOCAL_SWARM_URL,
            url: LOCAL_SWARM_URL,
            local: true,
            kind: "local" as const,
          },
          ...this.ctx.state.swarms().map((entry) => ({
            alias: entry.alias,
            cid: entry.cid,
            url: entry.cid,
            local: false,
            kind: "legacy" as const,
          })),
          ...hubSwarms.map((entry) => ({
            alias: entry.alias,
            cid: entry.url,
            url: entry.url,
            local: false,
            hub: true,
            kind: "hub" as const,
            owner: entry.owner,
            ...(entry.swarmId !== undefined ? { swarmId: entry.swarmId } : {}),
            knownAuthorityEpoch: entry.knownAuthorityEpoch,
            ...(entry.lastSeq !== undefined ? { lastSeq: entry.lastSeq } : {}),
            ...(entry.lastHeadCid !== undefined
              ? { lastHeadCid: entry.lastHeadCid }
              : {}),
          })),
        ];
        return { defaultSwarm: LOCAL_SWARM_URL, swarms };
      },

      swarmStatus: async ({ swarm }) => {
        const target = await this.ctx.resolveTargetSwarm(
          this.ctx.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const status = await this.ctx.hubManager.status(target.entry.alias);
          return {
            swarm: target.url,
            alias: status.alias,
            swarmId: status.swarmId,
            headCid: status.headCid,
            seq: status.seq,
            authorityEpoch: status.authorityEpoch,
            fsRootCid: status.fsRootCid,
            syncedAt: null,
            reachable: !status.offline,
            ...(status.offline ? { offline: true } : {}),
            transport: "hub",
            details: status,
          };
        }
        const url = target.url;
        const status = await this.ctx.withSwarmContext(
          (ctx) => inspectSwarmStatus(ctx, url, false),
          noopDiagnostic,
          { includeSecrets: false },
        );
        const rec = status as unknown as Record<string, unknown>;
        return {
          swarm: url,
          headCid: rec.headCid ?? rec.head ?? null,
          syncedAt: rec.syncedAt ?? rec.updatedAt ?? null,
          reachable: rec.reachable ?? true,
          transport: rec.transport ?? (isLocalSwarm(url) ? "local" : "p2p"),
          details: rec,
        };
      },

      swarmMembers: async ({ swarm }) => {
        const target = await this.ctx.resolveTargetSwarm(
          this.ctx.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const result = await this.ctx.hubManager.members(target.entry.alias);
          return {
            swarm: target.url,
            alias: result.alias,
            members: result.members,
          };
        }
        const url = target.url;
        const result = await this.ctx.withSwarmContext(
          (ctx) => swarmMembers(ctx, url, false),
          noopDiagnostic,
          { includeSecrets: false },
        );
        const rec = result as unknown as Record<string, unknown>;
        return {
          swarm: url,
          members: Array.isArray(rec.members) ? rec.members : [],
        };
      },

      swarmMeta: async ({ swarm }) => {
        const target = await this.ctx.resolveTargetSwarm(
          this.ctx.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const result = await this.ctx.hubManager.meta(target.entry.alias);
          return {
            swarm: result.swarm,
            alias: result.alias,
            swarmId: result.swarmId,
            title: result.meta.title,
            description: result.meta.description,
            schemaCid: null,
            headCid: result.headCid,
            seq: result.seq,
            meta: result.meta,
            ...(result.offline ? { offline: true } : {}),
          };
        }
        const url = target.url;
        return this.ctx.withSwarmContext(async (ctx) => {
          const header = await swarmHeader(ctx, url, false);
          const meta = await swarmMeta(ctx, header);
          const metaRec = meta as unknown as Record<string, unknown>;
          return {
            swarm: url,
            title: metaRec.title ?? metaRec.name ?? "",
            description: metaRec.description ?? "",
            schemaCid: metaRec.schemaCid ?? null,
            headCid: header.head.root,
            meta,
          };
        }, noopDiagnostic);
      },

      swarmSync: async ({ swarm }) => {
        const target = await this.ctx.resolveTargetSwarm(
          this.ctx.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const result = await this.ctx.hubManager.sync(target.entry.alias);
          return {
            swarm: result.swarm,
            alias: result.alias,
            swarmId: result.swarmId,
            previousHeadCid: result.previousHeadCid,
            headCid: result.headCid,
            seq: result.seq,
            authorityEpoch: result.authorityEpoch,
            updated: result.updated,
          };
        }
        const url = target.url;
        return this.ctx.withSwarmContext(
          async (ctx) => {
            let previousHeadCid: string | null = null;
            try {
              const before = await swarmHeader(ctx, url, false);
              previousHeadCid = before.head.root;
            } catch {
              // Ignore if not cached yet.
            }
            const after = await swarmHeader(ctx, url, true);
            const headCid = after.head.root;
            return {
              swarm: url,
              previousHeadCid,
              headCid,
              updated: previousHeadCid !== headCid,
            };
          },
          noopDiagnostic,
          { forceRefresh: true },
        );
      },

      swarmJoin: async (params) => {
        this.ctx.rememberRuntimeSecret(params.joinCode);
        const result = await this.ctx.hubManager.join(params);
        this.ctx.onSwarmChange?.(result.url);
        return { ...result };
      },

      swarmConnect: async (params) => {
        const result = await this.ctx.hubManager.connect(params);
        this.ctx.onSwarmChange?.(result.url);
        return { ...result };
      },

      swarmRm: async ({ swarm }) => {
        const trimmed = swarm.trim();
        if (trimmed === LOCAL_SWARM_ALIAS || trimmed === LOCAL_SWARM_URL) {
          throw new HostError(
            'Cannot remove the built-in "local" Swarm.',
            2,
            "INVALID_ARGUMENT",
            "hub",
          );
        }
        const hubEntry = await this.ctx.hubManager.resolve(trimmed);
        if (!hubEntry) {
          throw new HostError(
            `Unknown Remote Hub Swarm "${swarm}".`,
            1,
            "SWARM_NOT_FOUND",
            "hub",
          );
        }
        const removed = await this.ctx.hubManager.remove(hubEntry.alias);
        const currentDefault = this.ctx.state.config({ includeSecrets: false })[
          "swarm.default"
        ];
        if (currentDefault === hubEntry.url) {
          this.ctx.state.resetConfig("swarm.default");
        }
        this.ctx.onSwarmChange?.();
        return {
          removed: removed?.removed ?? hubEntry.alias,
          url: hubEntry.url,
          localRegistrationOnly: true,
        };
      },

      swarmProfileUpdate: async ({ swarm, name, description }) => {
        const trimmedName = name?.trim();
        if (!trimmedName) {
          syntax("swarm_profile_update requires a non-empty name.");
        }
        const result = await this.ctx.hubManager.updateProfile(swarm, {
          name: trimmedName,
          ...(description !== undefined ? { description } : {}),
        });
        return { ...result, updated: true };
      },

      // ---- 2. File System ----
      fsLs: async ({ target, swarm, path, recursive, all }) => {
        const defaultSwarm = this.ctx.defaultSwarmForMcpTarget(
          target,
          swarm,
          true,
        );
        const body: Record<string, unknown> = {
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined
            ? { swarm }
            : defaultSwarm !== undefined
              ? { swarm: defaultSwarm }
              : {}),
          ...(path !== undefined ? { path } : {}),
          ...(recursive !== undefined ? { recursive } : {}),
          ...(all !== undefined ? { all } : {}),
        };
        const result = (await this.ctx.handleSwarmFsLs(
          body,
          noopDiagnostic,
        )) as Record<string, unknown>;
        const rawEntries = Array.isArray(result.entries)
          ? (result.entries as Array<Record<string, unknown>>)
          : [];
        const store = rawEntries.some((entry) => entry.kind === "unknown")
          ? await this.ctx.getStore()
          : undefined;
        const entries = await Promise.all(
          rawEntries.map(async (record) => {
            if (
              record.kind === "unknown" &&
              store &&
              typeof record.cid === "string"
            ) {
              try {
                const parsedCid = CID.parse(record.cid);
                const bytes = await store.block.get(parsedCid.toString());
                const meta = inspectBlockMetadata(parsedCid, bytes);
                return {
                  ...record,
                  kind: meta.kind,
                };
              } catch {
                return record;
              }
            }
            return record;
          }),
        );
        const resolvedPath =
          typeof result.path === "string" && result.path.length > 0
            ? result.path
            : path && path.length > 0
              ? path
              : "/";
        return {
          swarm: result.swarm ?? null,
          rootCid: result.rootCid ?? null,
          path: resolvedPath,
          recursive: Boolean(result.recursive),
          all: Boolean(result.all),
          truncated: Boolean(result.truncated),
          entries,
        };
      },

      fsStat: async ({ target, swarm, path }) => {
        let effectiveTarget = target;
        // Keep backward compatibility for bare CIDs passed directly to MCP fs_stat.
        if (
          effectiveTarget !== undefined &&
          !/^(?:ipab|ipfs):/i.test(effectiveTarget)
        ) {
          const bareCid = tryParseCid(effectiveTarget);
          if (bareCid) {
            effectiveTarget = `ipfs://${bareCid}`;
          }
        }
        const defaultSwarm = this.ctx.defaultSwarmForMcpTarget(
          effectiveTarget,
          swarm,
          true,
        );
        const body: Record<string, unknown> = {
          ...(effectiveTarget !== undefined ? { target: effectiveTarget } : {}),
          ...(swarm !== undefined
            ? { swarm }
            : defaultSwarm !== undefined
              ? { swarm: defaultSwarm }
              : {}),
          ...(path !== undefined ? { path } : {}),
        };
        const result = (await this.ctx.handleSwarmFsStat(
          body,
          noopDiagnostic,
        )) as SwarmFsStatResult;
        // Only inspect Bundle schemaCid & cardPreview when the node is actually a Bundle directory.
        let schemaCid: string | null = null;
        let cardPreview: DaemonCardPreview | undefined;
        if (
          result.kind === "directory" &&
          result.isBundle === true &&
          typeof result.cid === "string"
        ) {
          try {
            const hubEntry =
              typeof result.swarm === "string" &&
              result.swarm.length > 0 &&
              !isLocalSwarm(result.swarm)
                ? await this.ctx.hubManager.resolve(result.swarm)
                : undefined;
            cardPreview = await this.ctx.readDaemonCardPreview(
              result.cid,
              undefined,
              DAEMON_API_PREVIEW_SCOPE_ID,
              hubEntry,
            );
            schemaCid = cardPreview.schemaCid;
          } catch {
            try {
              const inspected = (await this.ctx.handleStoreInspect(
                { ref: result.cid },
                new AbortController().signal,
                noopDiagnostic,
              )) as Record<string, unknown>;
              const typeCid = inspected.typeCid ?? inspected.schemaCid;
              if (typeof typeCid === "string") schemaCid = typeCid;
            } catch {
              // Non-Bundle or unreadable manifest simply has no schemaCid.
            }
          }
        }
        const isDirectCidTarget =
          effectiveTarget !== undefined && /^ipfs:\/\//i.test(effectiveTarget);
        const effectiveKind =
          isDirectCidTarget && result.isBundle === true && schemaCid !== null
            ? "bundle"
            : result.kind;
        return {
          target:
            target ??
            (result.swarm
              ? `ipab://${result.swarm}/${result.path}`
              : `ipfs://${result.rootCid}${result.path ? `/${result.path}` : ""}`),
          exists: Boolean(result.cid || result.virtual),
          kind: effectiveKind,
          cid: result.cid,
          size: result.size,
          ...(result.entryCount !== undefined
            ? { entryCount: result.entryCount }
            : {}),
          ...(result.isBundle !== undefined
            ? { isBundle: result.isBundle }
            : {}),
          schemaCid,
          ...(cardPreview !== undefined ? { cardPreview } : {}),
          swarm: result.swarm,
          rootCid: result.rootCid,
          path: result.path,
        };
      },

      fsCat: async ({ target, swarm, path, offset, maxBytes, raw }) => {
        const limit = maxBytes ?? 262144;
        if (!Number.isSafeInteger(limit) || limit < 1) {
          syntax("Invalid maxBytes; expected a positive integer.");
        }
        const defaultSwarm = this.ctx.defaultSwarmForMcpTarget(
          target,
          swarm,
          false,
        );
        const body: Record<string, unknown> = {
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined
            ? { swarm }
            : defaultSwarm !== undefined
              ? { swarm: defaultSwarm }
              : {}),
          ...(path !== undefined ? { path } : {}),
          ...(offset !== undefined ? { offset } : {}),
          limit: limit + 1,
          ...(raw !== undefined ? { raw } : {}),
        };
        const resolved = await this.ctx.resolveFsCat(body, noopDiagnostic);
        if (resolved.mode === "hub") {
          const combined = Buffer.from(
            resolved.bytes.buffer,
            resolved.bytes.byteOffset,
            resolved.bytes.byteLength,
          );
          const truncated = combined.byteLength > limit;
          const payload = truncated ? combined.subarray(0, limit) : combined;
          const binary = isBinaryBuffer(payload, !truncated);
          return {
            cid: resolved.cid,
            path: resolved.path,
            swarm: resolved.swarm,
            alias: resolved.alias,
            kind: resolved.kind,
            size: resolved.size,
            offset: resolved.offset,
            bytesRead: payload.byteLength,
            truncated,
            encoding: binary ? "base64" : "utf8",
            content: binary
              ? payload.toString("base64")
              : payload.toString("utf8"),
            seq: resolved.seq,
            headCid: resolved.headCid,
            ...(resolved.offline ? { offline: true } : {}),
          };
        }
        try {
          const chunks: Uint8Array[] = [];
          let total = 0;
          for await (const chunk of readCatStream(
            resolved.ctx.store,
            resolved.cid,
            resolved.kind,
            { offset: resolved.offset, limit: limit + 1 },
          )) {
            chunks.push(chunk);
            total += chunk.byteLength;
            if (total > limit) break;
          }
          const combined = Buffer.concat(chunks);
          const truncated = combined.byteLength > limit;
          const payload = truncated ? combined.subarray(0, limit) : combined;
          const binary = isBinaryBuffer(payload, !truncated);
          return {
            cid: resolved.cid,
            path: resolved.path,
            swarm: resolved.swarm,
            kind: resolved.kind,
            size: resolved.size,
            offset: resolved.offset,
            bytesRead: payload.byteLength,
            truncated,
            encoding: binary ? "base64" : "utf8",
            content: binary
              ? payload.toString("base64")
              : payload.toString("utf8"),
          };
        } finally {
          await this.ctx.finishSwarmContext(resolved.ctx);
        }
      },

      bundleInspect: async ({ target, filePath, maxBytes }) => {
        const controller = new AbortController();
        const named = parseNameReference(target);
        const swarm = named?.swarm
          ? await this.ctx.resolveMcpSwarmUrl(named.swarm)
          : named
            ? LOCAL_SWARM_URL
            : undefined;
        const inspected = (await this.ctx.handleStoreInspect(
          { ref: target, ...(swarm ? { swarm } : {}) },
          controller.signal,
          noopDiagnostic,
        )) as Record<string, unknown>;
        const cid = typeof inspected.cid === "string" ? inspected.cid : target;
        if (!filePath) {
          let cardPreview: DaemonCardPreview | undefined;
          try {
            cardPreview = await this.ctx.readDaemonCardPreview(
              cid,
              controller.signal,
            );
          } catch {
            // Non-content bundles (e.g. schema blocks) omit cardPreview.
          }
          return {
            cid,
            schemaCid: inspected.typeCid ?? inspected.schemaCid ?? null,
            files: inspected.files ?? [],
            manifest: inspected.manifest ?? null,
            ...(cardPreview !== undefined ? { cardPreview } : {}),
          };
        }
        const limit = maxBytes ?? 256 * 1024;
        const bundle = await openBundle(CID.parse(cid), {
          resolveCid: (key, options) =>
            this.ctx.resolveCidWithBuiltins(key, options),
        });
        const stream = await bundle.readFile(filePath);
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        for await (const chunk of stream) {
          const buf = Buffer.from(chunk);
          if (total + buf.byteLength > limit) {
            chunks.push(buf.subarray(0, Math.max(0, limit - total)));
            truncated = true;
            break;
          }
          chunks.push(buf);
          total += buf.byteLength;
        }
        const content = Buffer.concat(chunks).toString("utf8");
        return {
          cid,
          schemaCid: bundle.schemaKey,
          filePath,
          files: inspected.files ?? [],
          content,
          truncated,
        };
      },

      fsSet: async ({ target, cid, expectedCid }) => {
        if (!tryParseCid(cid)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "cid" must be a valid CID.',
            { field: "cid" },
            2,
          );
        }
        if (expectedCid !== undefined && !tryParseCid(expectedCid)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "expectedCid" must be a valid CID.',
            { field: "expectedCid" },
            2,
          );
        }
        const parsed = await this.ctx.parseTargetUriOrPath(
          target,
          undefined,
          undefined,
          { defaultToLocal: true },
        );
        const controller = new AbortController();
        const res = (await this.ctx.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: parsed.swarmUrl,
            path: parsed.path,
            cid,
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
          controller.signal,
        )) as Record<string, unknown>;
        return {
          target: parsed.targetLabel,
          previousCid: res.previousCid ?? null,
          cid: res.cid ?? cid,
          headCid: res.headCid ?? null,
        };
      },

      fsRm: async ({ target, expectedCid }) => {
        if (expectedCid !== undefined && !tryParseCid(expectedCid)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "expectedCid" must be a valid CID.',
            { field: "expectedCid" },
            2,
          );
        }
        const parsed = await this.ctx.parseTargetUriOrPath(
          target,
          undefined,
          undefined,
          { defaultToLocal: true },
        );
        const res = (await this.ctx.handleSwarmFsRm(
          {
            kind: "fs",
            swarm: parsed.swarmUrl,
            path: parsed.path,
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
        )) as Record<string, unknown>;
        return {
          target: parsed.targetLabel,
          removedCid: res.removedCid ?? res.previousCid ?? null,
          headCid: res.headCid ?? null,
        };
      },

      fsSearch: async ({ query, swarm, limit }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const res = (await this.ctx.handleSwarmSearch(
          {
            swarm: url,
            q: query,
            ...(limit !== undefined ? { limit } : {}),
          },
          noopDiagnostic,
        )) as Record<string, unknown>;
        const matches = Array.isArray(res.matches)
          ? res.matches
          : Array.isArray(res.items)
            ? res.items
            : [];
        const items = matches.map((rawItem) => {
          const item =
            rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
              ? (rawItem as Record<string, unknown>)
              : {};
          const bundle =
            item.bundle &&
            typeof item.bundle === "object" &&
            !Array.isArray(item.bundle)
              ? (item.bundle as Record<string, unknown>)
              : undefined;
          const aliasOrSwarm =
            typeof item.alias === "string" && item.alias
              ? item.alias
              : typeof item.swarm === "string" && item.swarm
                ? item.swarm
                : url;
          const name = typeof item.name === "string" ? item.name : "";
          const target =
            typeof item.reference === "string" && item.reference
              ? item.reference
              : typeof item.target === "string" && item.target
                ? item.target
                : name
                  ? `ipab://${aliasOrSwarm}/${name.replace(/^\/+/, "")}`
                  : "";
          const cid =
            typeof item.targetCid === "string"
              ? item.targetCid
              : typeof item.cid === "string"
                ? item.cid
                : null;
          const schemaCid =
            typeof bundle?.schemaCid === "string"
              ? bundle.schemaCid
              : typeof item.schemaCid === "string"
                ? item.schemaCid
                : null;
          const snippetParts = [
            typeof bundle?.title === "string" ? bundle.title.trim() : "",
            typeof bundle?.description === "string"
              ? bundle.description.trim()
              : "",
          ].filter(Boolean);
          const snippet =
            typeof item.snippet === "string" && item.snippet.trim()
              ? item.snippet.trim()
              : snippetParts.length > 0
                ? snippetParts.join(" — ")
                : undefined;
          return {
            ...item,
            target,
            cid,
            schemaCid,
            ...(snippet !== undefined ? { snippet } : {}),
          };
        });
        return { items, swarm: url };
      },

      historyList: ({ limit, target, status }) => {
        const result = this.ctx.handleRunsList({
          ...(limit !== undefined ? { limit } : {}),
          ...(status !== undefined ? { status } : {}),
        }) as { items?: RunRecord[] };
        let runs = Array.isArray(result.items) ? result.items : [];
        if (target) {
          runs = runs.filter(
            (r) =>
              r.appCid === target ||
              r.outputCid === target ||
              r.argv.includes(target),
          );
        }
        return Promise.resolve({
          runs: runs.map((r) => ({
            runId: r.id,
            target: r.argv[0] ?? r.appCid,
            inputCid: r.argv[0] ?? null,
            outputCid: r.outputCid,
            outputPath: r.outputPath ? `ipab://local/${r.outputPath}` : null,
            status: r.status,
            startedAt: r.startedAt,
            ...(r.endedAt ? { finishedAt: r.endedAt } : {}),
          })),
        });
      },

      sessionListUnified: (params) => this.ctx.listUnifiedSessions(params),

      sessionInspectUnified: async (sessionId) => {
        const detail = await this.ctx.inspectUnifiedSession(sessionId);
        return {
          session: detail.session as Record<string, unknown>,
          tools: detail.tools,
          views: detail.views,
          ...(detail.run !== undefined ? { run: detail.run } : {}),
        };
      },

      sessionNoteSet: (params) =>
        this.ctx.setSessionNote(
          params.sessionId,
          params.note,
          params.expectedNoteVersion,
        ),

      sessionNoteHistory: (params) =>
        this.ctx.getSessionNoteHistory(params.sessionId, {
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.order !== undefined ? { order: params.order } : {}),
          ...(params.beforeSeq !== undefined
            ? { beforeSeq: params.beforeSeq }
            : {}),
          ...(params.afterSeq !== undefined
            ? { afterSeq: params.afterSeq }
            : {}),
        }),

      // ---- 4. Profile ----
      profileGet: async () => {
        const profile = (await this.ctx.withSwarmContext(
          (ctx) => accountProfile(ctx),
          noopDiagnostic,
          { includeSecrets: false },
        )) as unknown as Record<string, unknown>;
        const hubCount = (await this.ctx.hubManager.list()).length;
        return {
          identityId: profile.publicKey ?? profile.account ?? profile.id ?? "",
          name: profile.name ?? "",
          description: profile.description ?? "",
          ...(profile.publicKey ? { publicKey: profile.publicKey } : {}),
          swarmsCount: this.ctx.state.swarms().length + 1 + hubCount,
          profile,
        };
      },

      profileUpdate: async ({ name, description }) => {
        const updated = (await this.ctx.handleSwarmGovernance(
          "profile",
          {
            ...(name !== undefined ? { name } : {}),
            ...(description !== undefined ? { description } : {}),
          },
          noopDiagnostic,
        )) as Record<string, unknown>;
        const profile =
          updated.profile && typeof updated.profile === "object"
            ? (updated.profile as Record<string, unknown>)
            : updated;
        return {
          identityId: profile.publicKey ?? profile.account ?? profile.id ?? "",
          name: profile.name ?? name ?? "",
          description: profile.description ?? description ?? "",
          updated: true,
        };
      },

      configGet: ({ key }) => {
        const saved = this.ctx.state.config({ includeSecrets: false });
        const items = effectiveConfig(
          saved,
          { json: false, stateDir: this.ctx.stateDir },
          this.ctx.env,
          (reference) => this.ctx.state.resolveSwarm(reference),
        ).map(visibleConfig);
        if (key) {
          const resolvedKey =
            key === "state-dir" ? "state-dir" : configKey(key);
          const found = items.find((entry) => entry.key === resolvedKey);
          return Promise.resolve({ items: found ? [found] : [] });
        }
        return Promise.resolve({ items });
      },

      // ---- 5. Apps ----
      appList: async ({ swarm, query }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const result = await this.ctx.handleSwarmAppsList(
          {
            swarm: url,
            ...(query !== undefined ? { query } : {}),
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      appInspect: async ({ app, swarm }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const result = await this.ctx.handleSwarmAppsInspect(
          {
            swarm: url,
            app,
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      appSet: async ({ name, appRef, swarm, replace, expectedCid }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const result = await this.ctx.handleSwarmAppsSet(
          {
            swarm: url,
            name,
            appRef,
            ...(replace !== undefined ? { replace } : {}),
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
        );
        return result;
      },

      appRm: async ({ name, swarm, expectedCid }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const result = await this.ctx.handleSwarmAppsRm(
          {
            swarm: url,
            name,
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
        );
        return result;
      },

      bindingList: async ({ swarm, query, onlyBound }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const result = await this.ctx.handleSwarmBindingsList(
          {
            swarm: url,
            ...(query !== undefined ? { query } : {}),
            onlyBound: onlyBound ?? false,
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      bindingInspect: async ({ schemaCid, target, swarm }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const result = await this.ctx.handleSwarmBindingsInspect(
          {
            swarm: url,
            ...(schemaCid !== undefined ? { schemaCid } : {}),
            ...(target !== undefined ? { target } : {}),
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      bindingResolve: async ({ target, schemaCid, swarm }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        if (!target && !schemaCid) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Either "target" or "schemaCid" is required for binding_resolve.',
            {},
            2,
          );
        }
        const targetOrSchema = schemaCid ?? target!;
        const result = await this.ctx.handleBindingResolve(
          {
            swarm: url,
            targetOrSchema,
          },
          noopDiagnostic,
        );
        return {
          ...result,
          target: target ?? result.target,
        };
      },

      bindingSet: async ({ schemaCid, appRef, swarm }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        const controller = new AbortController();
        const res = (await this.ctx.handleSwarmFsSet(
          {
            kind: "register",
            swarm: url,
            schema: schemaCid,
            app: appRef,
            replace: true,
          },
          noopDiagnostic,
          controller.signal,
        )) as Record<string, unknown>;
        return {
          schemaCid,
          appCid: res.appCid ?? appRef,
          updated: true,
        };
      },

      bindingRm: async ({ schemaCid, swarm }) => {
        const url = await this.ctx.resolveMcpCatalogSwarmUrl(swarm);
        await this.ctx.handleSwarmFsRm(
          {
            kind: "register",
            swarm: url,
            schema: schemaCid,
          },
          noopDiagnostic,
        );
        return { schemaCid, updated: true };
      },

      // ---- 6. Templates ----
      templateList: async ({ swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const resolvedSwarm = await this.ctx.resolveTargetSwarm(url);
        const list =
          resolvedSwarm.kind === "hub"
            ? await this.ctx.hubManager.withVerifiedCatalogSession(
                resolvedSwarm.entry.alias,
                {},
                (session) => listHubTemplates(session),
              )
            : await this.ctx.withSwarmContext(
                (ctx) => swarmTemplates(ctx, resolvedSwarm.url),
                noopDiagnostic,
                { includeSecrets: false },
              );
        return {
          swarm: resolvedSwarm.url,
          templates: list.map((tpl) => {
            const rec = tpl as unknown as Record<string, unknown>;
            return {
              name: rec.name ?? "",
              cid: rec.cid ?? rec.templateCid ?? "",
              schemaCid: rec.schemaCid ?? rec.typeCid ?? null,
              ...(typeof rec.description === "string"
                ? { description: rec.description }
                : {}),
            };
          }),
        };
      },

      templateInspect: async ({ template, swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const resolvedSwarm = await this.ctx.resolveTargetSwarm(url);
        if (resolvedSwarm.kind === "hub") {
          const named = parseNameReference(template);
          if (named && named.swarm) {
            const namedSwarm = await this.ctx.resolveTargetSwarm(named.swarm);
            if (namedSwarm.kind === "hub") {
              return await this.ctx.hubManager.withVerifiedCatalogSession(
                namedSwarm.entry.alias,
                {},
                async (session) => {
                  const resolved = await this.ctx.hubManager.resolvePath(
                    namedSwarm.entry.alias,
                    named.name,
                  );
                  const inspected = await inspectTemplate(
                    session.store,
                    resolved.cid,
                  );
                  const outputTree = await templateOutputTree(
                    session.store,
                    inspected.templateCid,
                  );
                  return {
                    name: inspected.title || template,
                    cid: inspected.templateCid,
                    schemaCid: inspected.typeCid,
                    description: inspected.description,
                    parameters: inspected.parameters,
                    outputTree,
                  };
                },
              );
            }
          } else {
            return await this.ctx.hubManager.withVerifiedCatalogSession(
              resolvedSwarm.entry.alias,
              {},
              async (session) => {
                let resolvedCid: string;
                if (tryParseCid(template)) {
                  resolvedCid = template;
                } else if (named) {
                  const resolved = await this.ctx.hubManager.resolvePath(
                    resolvedSwarm.entry.alias,
                    named.name,
                  );
                  resolvedCid = resolved.cid;
                } else {
                  resolvedCid = await resolveHubTemplateSelector(
                    session,
                    template,
                  );
                }
                const inspected = await inspectTemplate(
                  session.store,
                  resolvedCid,
                );
                const outputTree = await templateOutputTree(
                  session.store,
                  inspected.templateCid,
                );
                return {
                  name: inspected.title || template,
                  cid: inspected.templateCid,
                  schemaCid: inspected.typeCid,
                  description: inspected.description,
                  parameters: inspected.parameters,
                  outputTree,
                };
              },
            );
          }
        }
        return this.ctx.withSwarmContext(async (ctx) => {
          let resolvedCid: string;
          if (tryParseCid(template)) {
            resolvedCid = template;
          } else if (parseNameReference(template)) {
            const resolved = await resolveReference(
              ctx,
              template,
              resolvedSwarm.url,
              (localRef) => this.ctx.state.resolve(localRef),
            );
            resolvedCid = resolved.cid;
          } else {
            resolvedCid = await resolveTemplateSelector(
              ctx,
              template,
              resolvedSwarm.url,
            );
          }
          const inspected = await inspectTemplate(ctx.store, resolvedCid);
          const outputTree = await templateOutputTree(
            ctx.store,
            inspected.templateCid,
          );
          return {
            name: inspected.title || template,
            cid: inspected.templateCid,
            schemaCid: inspected.typeCid,
            description: inspected.description,
            parameters: inspected.parameters,
            outputTree,
          };
        }, noopDiagnostic);
      },

      templateSet: async ({ name, cid, swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const controller = new AbortController();
        const res = (await this.ctx.handleSwarmFsSet(
          {
            kind: "template",
            swarm: url,
            name,
            source: cid,
          },
          noopDiagnostic,
          controller.signal,
        )) as Record<string, unknown>;
        return {
          name,
          cid: res.targetCid ?? res.cid ?? cid,
          updated: true,
        };
      },

      templateRm: async ({ name, swarm, expectedCid }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const resolvedSwarm = await this.ctx.resolveTargetSwarm(url);
        let expect = expectedCid;
        if (expect === undefined) {
          try {
            if (resolvedSwarm.kind === "hub") {
              const items =
                await this.ctx.hubManager.withVerifiedCatalogSession(
                  resolvedSwarm.entry.alias,
                  { refresh: true },
                  (session) => listHubTemplates(session, name),
                );
              expect = items[0]?.targetCid ?? items[0]?.templateCid;
            } else {
              const items = await this.ctx.withSwarmContext(
                (ctx) => swarmTemplates(ctx, resolvedSwarm.url, name),
                noopDiagnostic,
                { includeSecrets: false },
              );
              expect = items[0]?.targetCid ?? items[0]?.templateCid;
            }
          } catch (cause) {
            if (
              cause instanceof HostError &&
              (cause.code === "NOT_FOUND" ||
                cause.message.includes("was not found"))
            ) {
              throw new SessionRegistryError(
                "NOT_FOUND",
                `Template "${name}" was not found in swarm "${url}".`,
                { name, swarm: url },
                1,
              );
            }
            throw cause;
          }
        }
        if (!expect) {
          throw new SessionRegistryError(
            "NOT_FOUND",
            `Template "${name}" was not found in swarm "${url}".`,
            { name, swarm: url },
            1,
          );
        }
        await this.ctx.handleSwarmFsRm(
          {
            kind: "template",
            swarm: url,
            name,
            expect,
          },
          noopDiagnostic,
        );
        return { name, updated: true };
      },

      // ---- 7. Skills ----
      skillList: async ({ swarm, schemaCid }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const resolvedSwarm = await this.ctx.resolveTargetSwarm(url);
        if (resolvedSwarm.kind === "hub") {
          const skills: Array<Record<string, unknown>> = [];
          await this.ctx.hubManager.withVerifiedCatalogSession(
            resolvedSwarm.entry.alias,
            {},
            async (session) => {
              if (schemaCid) {
                const resolvedSchema = this.ctx.state.resolve(
                  schemaAlias(schemaCid),
                  true,
                );
                const bound = await resolveHubTypeSkill(
                  session,
                  resolvedSchema,
                );
                if (bound) {
                  skills.push({
                    name: bound.name,
                    cid: bound.cid,
                    schemaCid: bound.schemaCid,
                    ...(bound.description
                      ? { description: bound.description }
                      : {}),
                  });
                }
              } else {
                const [universal, typed] = await Promise.all([
                  listHubGlobalSkills(session, []),
                  listHubTypeSkills(session),
                ]);
                for (const s of universal) {
                  skills.push({
                    name: s.name,
                    cid: s.cid,
                    ...(s.description ? { description: s.description } : {}),
                  });
                }
                for (const t of typed) {
                  skills.push({
                    name: t.name,
                    cid: t.cid,
                    schemaCid: t.schemaCid,
                    ...(t.description ? { description: t.description } : {}),
                  });
                }
              }
            },
          );
          return { swarm: resolvedSwarm.url, skills };
        }
        return this.ctx.withSwarmContext(
          async (ctx) => {
            const skills: Array<Record<string, unknown>> = [];
            if (schemaCid) {
              const resolvedSchema = this.ctx.state.resolve(
                schemaAlias(schemaCid),
                true,
              );
              const bound = await swarmTypeSkill(ctx, url, resolvedSchema);
              if (bound) {
                skills.push({
                  name: bound.name,
                  cid: bound.cid,
                  schemaCid: bound.schemaCid,
                  ...(bound.description
                    ? { description: bound.description }
                    : {}),
                });
              }
            } else {
              const owner = `mcp-skill-list:${randomUUID()}`;
              try {
                const universal = await swarmSkills(ctx, url, [], owner);
                for (const s of universal) {
                  skills.push({
                    name: s.name,
                    cid: s.cid,
                    ...(s.description ? { description: s.description } : {}),
                  });
                }
              } finally {
                await ctx.store.retain(owner, []).catch(() => {});
              }
              const typed = await swarmTypeSkills(ctx, url);
              for (const t of typed) {
                skills.push({
                  name: t.name,
                  cid: t.cid,
                  schemaCid: t.schemaCid,
                  ...(t.description ? { description: t.description } : {}),
                });
              }
            }
            return { swarm: url, skills };
          },
          noopDiagnostic,
          { includeSecrets: false },
        );
      },

      skillGet: async ({ skill, swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const resolvedSwarm = await this.ctx.resolveTargetSwarm(url);
        if (resolvedSwarm.kind === "hub") {
          return await this.ctx.hubManager.withVerifiedCatalogSession(
            resolvedSwarm.entry.alias,
            {},
            async (session) => {
              let cid: string;
              let skillName = skill;
              const named = parseNameReference(skill);
              if (tryParseCid(skill)) {
                cid = skill;
              } else if (named) {
                const targetHub = named.swarm
                  ? await this.ctx.resolveTargetSwarm(named.swarm)
                  : resolvedSwarm;
                if (targetHub.kind !== "hub") {
                  throw new HostError(
                    `Cross-swarm local URI "${skill}" is not supported on Hub skill_get.`,
                    1,
                    "NOT_FOUND",
                    "state",
                  );
                }
                const resolved = await this.ctx.hubManager.resolvePath(
                  targetHub.entry.alias,
                  named.name,
                );
                cid = resolved.cid;
              } else {
                const list = await listHubGlobalSkills(session, []);
                const found = list.find(
                  (s) => s.name === skill || s.identity === skill,
                );
                if (found) {
                  cid = found.cid;
                  skillName = found.identity || found.name;
                } else {
                  const typed = await listHubTypeSkills(session);
                  const foundTyped = typed.find(
                    (t) => t.name === skill || t.schemaCid === skill,
                  );
                  if (foundTyped) {
                    cid = foundTyped.cid;
                    skillName = foundTyped.name;
                  } else {
                    throw new HostError(
                      `Skill "${skill}" was not found.`,
                      1,
                      "NOT_FOUND",
                      "state",
                    );
                  }
                }
              }
              const bundle = await openBundle(CID.parse(cid), {
                resolveCid: (key, options) =>
                  this.ctx.resolveCidWithBuiltins(key, options, session.store),
              });
              const entryStream = await bundle.readFile(bundle.manifest.entry);
              const chunks: Buffer[] = [];
              for await (const chunk of entryStream) {
                chunks.push(Buffer.from(chunk));
              }
              return {
                name: bundle.manifest.title || skillName,
                cid,
                content: Buffer.concat(chunks).toString("utf8"),
                metadata: {
                  title: bundle.manifest.title,
                  description: bundle.manifest.description,
                  entry: bundle.manifest.entry,
                  schemaCid: bundle.schemaKey,
                },
              };
            },
          );
        }
        return this.ctx.withSwarmContext(async (ctx) => {
          let cid: string;
          let skillName = skill;
          if (tryParseCid(skill)) {
            cid = skill;
          } else if (parseNameReference(skill)) {
            const resolved = await resolveReference(
              ctx,
              skill,
              url,
              (localRef) => this.ctx.state.resolve(localRef),
            );
            cid = resolved.cid;
          } else {
            const owner = `mcp-skill-get:${randomUUID()}`;
            try {
              const list = await swarmSkills(ctx, url, [], owner);
              const found = list.find(
                (s) => s.name === skill || s.identity === skill,
              );
              if (found) {
                cid = found.cid;
                skillName = found.identity || found.name;
              } else {
                const typed = await swarmTypeSkills(ctx, url);
                const foundTyped = typed.find(
                  (t) => t.name === skill || t.schemaCid === skill,
                );
                if (foundTyped) {
                  cid = foundTyped.cid;
                  skillName = foundTyped.name;
                } else if (skill.startsWith("builtin://")) {
                  const resolved = await resolveReference(
                    ctx,
                    skill,
                    url,
                    (localRef) => this.ctx.state.resolve(localRef),
                  );
                  cid = resolved.cid;
                } else {
                  throw new HostError(
                    `Skill "${skill}" was not found.`,
                    1,
                    "NOT_FOUND",
                    "state",
                  );
                }
              }
            } finally {
              await ctx.store.retain(owner, []).catch(() => {});
            }
          }
          const bundle = await openBundle(CID.parse(cid), {
            resolveCid: (key, options) =>
              this.ctx.resolveCidWithBuiltins(key, options, ctx.store),
          });
          const entryStream = await bundle.readFile(bundle.manifest.entry);
          const chunks: Buffer[] = [];
          for await (const chunk of entryStream) {
            chunks.push(Buffer.from(chunk));
          }
          return {
            name: bundle.manifest.title || skillName,
            cid,
            content: Buffer.concat(chunks).toString("utf8"),
            metadata: {
              title: bundle.manifest.title,
              description: bundle.manifest.description,
              entry: bundle.manifest.entry,
              schemaCid: bundle.schemaKey,
            },
          };
        }, noopDiagnostic);
      },

      skillSet: async ({ name, cid, schemaCid, swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const controller = new AbortController();
        await this.ctx.handleSwarmFsSet(
          {
            kind: "skill",
            swarm: url,
            skill: cid,
            global: !schemaCid,
            ...(schemaCid ? { types: [schemaCid] } : {}),
            replace: true,
          },
          noopDiagnostic,
          controller.signal,
        );
        return {
          name,
          cid,
          ...(schemaCid ? { schemaCid } : {}),
          updated: true,
        };
      },

      skillRm: async ({ name, schemaCid, swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        await this.ctx.handleSwarmFsRm(
          {
            kind: "skill",
            swarm: url,
            ...(!schemaCid ? { globalName: name } : {}),
            ...(schemaCid ? { types: [schemaCid] } : {}),
          },
          noopDiagnostic,
        );
        return { name, ...(schemaCid ? { schemaCid } : {}), updated: true };
      },

      skillSync: async ({ swarm }) => {
        const url = await this.ctx.resolveMcpSwarmUrl(swarm);
        const resolvedSwarm = await this.ctx.resolveTargetSwarm(url);
        const result = await this.ctx.withSwarmContext(async (ctx) => {
          if (resolvedSwarm.kind === "hub") {
            const hubEntry = resolvedSwarm.entry;
            const managed = await manageSkills(ctx, hubEntry.url, {
              sync: true,
              names: [],
              agents: [],
              overrideExisting: false,
              dryRun: false,
              yes: true,
              tty: false,
              confirm: () => Promise.resolve(false),
              preview: (text) => ctx.diagnostic?.(`[${hubEntry.url}] ${text}`),
              discovery: {
                discover: () =>
                  this.ctx.hubManager.withVerifiedCatalogSession(
                    hubEntry.alias,
                    { refresh: true },
                    (session) => listHubGlobalSkills(session, []),
                  ),
                expectedFiles: (skill) =>
                  this.ctx.hubManager.withVerifiedCatalogSession(
                    hubEntry.alias,
                    {},
                    async (session) =>
                      expectedFilesFromEntries(
                        await readBundleFiles(session.store, skill.cid),
                      ),
                  ),
                stageSkill: async (skill, destination) => {
                  await this.ctx.hubManager.bridgeCidToStore(
                    hubEntry,
                    skill.cid,
                    ctx.store,
                  );
                  return getBundle(ctx.store, skill.cid, destination);
                },
              },
            });
            if (!managed.ok) {
              throw new HostError(
                "Skills synchronization failed; inspect conflicts and installer diagnostics above. Existing protected installations were preserved.",
              );
            }
            return managed;
          }
          await swarmHeader(ctx, url, true, "local-first");
          ctx.forceRefresh = false;
          const managed = await manageSkills(ctx, url, {
            sync: true,
            names: [],
            agents: [],
            overrideExisting: false,
            dryRun: false,
            yes: true,
            tty: false,
            confirm: () => Promise.resolve(false),
            preview: (text) => ctx.diagnostic?.(`[${url}] ${text}`),
          });
          if (!managed.ok) {
            throw new HostError(
              "Skills synchronization failed; inspect conflicts and installer diagnostics above. Existing protected installations were preserved.",
            );
          }
          return managed;
        }, noopDiagnostic);
        const synced = result.results.filter(
          (entry) =>
            entry.status === "installed" || entry.status === "recovered",
        );
        const syncedNames = new Set(synced.map((entry) => entry.name));
        const failedNames = new Set(
          result.results
            .filter((entry) => entry.status === "failed")
            .map((entry) => entry.name),
        );
        const skipped = result.items
          .filter(
            (item) =>
              !syncedNames.has(item.name) && !failedNames.has(item.name),
          )
          .map((item) => ({
            name: item.name,
            cid: item.cid,
            status: item.status,
            ...(item.problems.length > 0 ? { problems: item.problems } : {}),
          }));
        return {
          swarm: url,
          synced,
          skipped,
          details: {
            ok: result.ok,
            installer: result.installer,
            agents: result.agents,
            items: result.items,
            results: result.results,
            orphaned: result.orphaned,
          },
        };
      },
    };
  }
}
