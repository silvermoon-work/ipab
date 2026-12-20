import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { appSchemaCid, schemaAlias } from "../app-definition.js";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "../app-reference.js";
import { resolveLocalBundleInput, snapshotLocalBundle } from "../authoring.js";
import { isLocalSwarm, LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "../config.js";
import {
  HUB_ROOT_METADATA_FILES,
  type DaemonHubManager,
} from "../daemon-hub.js";
import { HostError, message, syntax } from "../errors.js";
import { Ownership } from "../history.js";
import { beginShutdownSpan, endShutdownSpan } from "../shutdown-trace.js";
import type { HubSwarmEntry } from "../hub-store.js";
import { formatNameReference, parseNameReference } from "../name-reference.js";
import {
  hubSearchIndexKey,
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  validateSearchParams,
} from "../search-index.js";
import { validateSearchQuery } from "../search-query.js";
import { manageSkills, planSwarmSkillsReadOnly } from "../skills.js";
import {
  listHubGlobalSkills,
  listHubTemplates,
  listHubTypeSkills,
  removeHubSkill,
  removeHubTemplate,
  resolveHubTypeSkill,
  setHubSkill,
  setHubTemplate,
  showHubTemplate,
} from "./hub-catalog.js";
import { createAssociation, exactCid, type State } from "../state.js";
import {
  bindPublicationSource,
  removeSwarmAssociation,
  removeSwarmSkill,
  removeSwarmTemplate,
  resolveReference,
  retiredLegacySwarmError,
  searchNames,
  setSwarmAssociation,
  setSwarmSkill,
  setSwarmTemplate,
  swarmRegistrations,
  swarmTemplates,
  swarmTypeSkill,
  swarmTypeSkills,
  updateAccountProfile,
  type InProcessKeyedMutex,
  type SwarmContext,
} from "../swarm.js";
import {
  inspectBlockMetadata,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  readCatStream,
  type SwarmFsNodeKind,
  type SwarmFsStatResult,
} from "../swarm-fs-core.js";
import {
  listDirectCidPath,
  listSwarmFsPath,
  removeSwarmFsPath,
  setSwarmFsPath,
  statDirectCidPath,
  statSwarmFsPath,
} from "../swarm-fs.js";
import { templateOutputTree } from "../template-presentation.js";
import { inspectTemplate } from "../templates.js";
import {
  defined,
  inspectBundleEntry,
  optionalBoolean,
  optionalString,
  optionalStringArray,
  requireString,
  requireSwarmParam,
  swarmFsMutexKey,
} from "./helpers.js";

export interface DaemonSwarmFsHost {
  readonly state: State;
  readonly mutex: InProcessKeyedMutex;
  readonly hubManager: DaemonHubManager;
  readonly onSwarmChange: ((url?: string) => void) | undefined;
  getStore(): Promise<IpfsStore>;
  resolveLocalRef(reference: string, schemaOnly?: boolean): string;
  invalidateSwarmDirectory(swarmUrl: string): void;
  formatSwarmDisplayLabel(
    target:
      | { readonly kind: "local"; readonly url: string }
      | {
          readonly kind: "hub";
          readonly entry: HubSwarmEntry;
          readonly url: string;
        }
      | { readonly kind: "legacy"; readonly url: string },
  ): string;
  bareAppNotFoundError(
    name: string,
    searchedSwarms: readonly string[],
    appPath?: string,
  ): HostError;
  lookupBareAppInSwarm(
    target:
      | { readonly kind: "local"; readonly url: string }
      | {
          readonly kind: "hub";
          readonly entry: HubSwarmEntry;
          readonly url: string;
        }
      | { readonly kind: "legacy"; readonly url: string },
    name: string,
    options?: {
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
      readonly diagnostic?: (text: string, progress?: boolean) => void;
      readonly context?: SwarmContext;
      readonly store?: IpfsStore;
      readonly bridgeToStore?: boolean;
      readonly readMode?: "active" | "local-first";
    },
  ): Promise<{ readonly cid: string; readonly appPath: string } | null>;
  createSwarmContext(
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean | undefined; includeSecrets?: boolean },
  ): Promise<SwarmContext>;
  finishSwarmContext(ctx: SwarmContext): Promise<void>;
  withSwarmContext<T>(
    fn: (ctx: SwarmContext) => Promise<T>,
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean; includeSecrets?: boolean },
  ): Promise<T>;
}

export class DaemonSwarmFsHandlers {
  constructor(private readonly ctx: DaemonSwarmFsHost) {}

  // ---- Swarm domain handlers ----

  async resolveTargetSwarm(ref: string): Promise<
    | { readonly kind: "local"; readonly url: string }
    | {
        readonly kind: "hub";
        readonly entry: HubSwarmEntry;
        readonly url: string;
      }
    | { readonly kind: "legacy"; readonly url: string }
  > {
    const trimmed = ref.trim();
    if (trimmed === LOCAL_SWARM_ALIAS || trimmed === LOCAL_SWARM_URL) {
      return { kind: "local", url: LOCAL_SWARM_URL };
    }
    const hubEntry = await this.ctx.hubManager.resolve(trimmed);
    if (hubEntry) {
      return { kind: "hub", entry: hubEntry, url: hubEntry.url };
    }
    const url = this.ctx.state.resolveSwarm(trimmed);
    return isLocalSwarm(url) ? { kind: "local", url } : { kind: "legacy", url };
  }

  async resolveFsReadRequest(
    body: Record<string, unknown>,
    options: { allowTrailingSlash: boolean; allowEmpty: boolean },
  ): Promise<
    | {
        mode: "cid";
        rootCid: string;
        subpath: string;
        swarmHint?: string;
        hubHint?: HubSwarmEntry;
        displayTarget: string;
      }
    | {
        mode: "swarm";
        target:
          | { readonly kind: "local"; readonly url: string }
          | {
              readonly kind: "hub";
              readonly entry: HubSwarmEntry;
              readonly url: string;
            }
          | { readonly kind: "legacy"; readonly url: string };
        url: string;
        path: string;
        displayTarget: string;
      }
  > {
    const rawTarget = optionalString(body, "target");
    const rawSwarm = optionalString(body, "swarm");
    const rawPath = optionalString(body, "path");

    const input = rawTarget ?? rawPath;
    const parsed = parseFsReadTarget(input, {
      allowRoot: true,
      allowTrailingSlash: options.allowTrailingSlash,
      allowEmpty: options.allowEmpty,
    });

    if (parsed.mode === "cid") {
      const hintTarget = rawSwarm
        ? await this.resolveTargetSwarm(rawSwarm)
        : undefined;
      return {
        mode: "cid",
        rootCid: parsed.rootCid,
        subpath: parsed.subpath,
        ...(hintTarget !== undefined ? { swarmHint: hintTarget.url } : {}),
        ...(hintTarget?.kind === "hub" ? { hubHint: hintTarget.entry } : {}),
        displayTarget:
          rawTarget ??
          (parsed.subpath
            ? `ipfs://${parsed.rootCid}/${parsed.subpath}`
            : `ipfs://${parsed.rootCid}`),
      };
    }

    if (parsed.swarm !== undefined && rawSwarm !== undefined) {
      const uriTarget = await this.resolveTargetSwarm(parsed.swarm);
      const flagTarget = await this.resolveTargetSwarm(rawSwarm);
      if (uriTarget.url !== flagTarget.url) {
        syntax(
          `Target URI selects Swarm "${parsed.swarm}" which conflicts with --swarm "${rawSwarm}".`,
        );
      }
    }
    const target =
      parsed.swarm !== undefined
        ? await this.resolveTargetSwarm(parsed.swarm)
        : await this.resolveTargetSwarm(requireSwarmParam(body));
    return {
      mode: "swarm",
      target,
      url: target.url,
      path: parsed.path,
      displayTarget: rawTarget ?? rawPath ?? "/",
    };
  }

  async resolveFsCat(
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
  > {
    const resolved = await this.resolveFsReadRequest(body, {
      allowTrailingSlash: false,
      allowEmpty: false,
    });
    const rawOffset = body.offset;
    let offset = 0;
    if (rawOffset !== undefined) {
      if (
        typeof rawOffset !== "number" ||
        !Number.isSafeInteger(rawOffset) ||
        rawOffset < 0
      ) {
        syntax("Invalid offset; expected a non-negative integer.");
      }
      offset = rawOffset;
    }
    const rawLimit = body.limit;
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (
        typeof rawLimit !== "number" ||
        !Number.isSafeInteger(rawLimit) ||
        rawLimit < 1
      ) {
        syntax("Invalid limit; expected a positive integer.");
      }
      limit = rawLimit;
    }
    const entry = optionalBoolean(body, "entry") ?? false;
    const raw = optionalBoolean(body, "raw") ?? false;
    const refresh = optionalBoolean(body, "refresh");
    const isSwarmRootPath =
      resolved.mode === "swarm" &&
      (resolved.path === "" || resolved.path === "/");
    const unwrapBundleEntry = entry || (!raw && !isSwarmRootPath);

    if (
      (resolved.mode === "swarm" && resolved.target.kind === "hub") ||
      (resolved.mode === "cid" && resolved.hubHint !== undefined)
    ) {
      const hubEntry =
        resolved.mode === "swarm"
          ? (
              resolved.target as {
                readonly kind: "hub";
                readonly entry: HubSwarmEntry;
              }
            ).entry
          : resolved.hubHint!;
      try {
        const catResult = await this.ctx.hubManager.fsCat(hubEntry.alias, {
          ...(resolved.mode === "cid"
            ? {
                cid: resolved.rootCid,
                ...(resolved.subpath ? { subpath: resolved.subpath } : {}),
              }
            : { path: resolved.path }),
          offset,
          ...(limit !== undefined ? { limit } : {}),
          raw,
          ...(refresh !== undefined ? { refresh } : {}),
          ...(signal ? { signal } : {}),
        });
        return {
          mode: "hub",
          bytes: catResult.bytes,
          cid: catResult.cid,
          kind: catResult.kind,
          size: catResult.size,
          path: catResult.path,
          swarm: catResult.swarm,
          alias: catResult.alias,
          offset: catResult.offset,
          limit,
          raw,
          truncated: catResult.truncated,
          seq: catResult.seq,
          headCid: catResult.headCid,
          ...(catResult.offline ? { offline: true as const } : {}),
        };
      } catch (hubErr) {
        if (
          unwrapBundleEntry &&
          hubErr instanceof HostError &&
          hubErr.code === "IS_DIRECTORY" &&
          resolved.mode === "swarm"
        ) {
          const hubStat = await this.ctx.hubManager.fsStat(hubEntry.alias, {
            path: resolved.path,
            ...(refresh !== undefined ? { refresh } : {}),
            ...(signal ? { signal } : {}),
          });
          if (hubStat.kind === "directory" && hubStat.isBundle && hubStat.cid) {
            const ctx = await this.ctx.createSwarmContext(diagnostic, {
              forceRefresh: refresh,
            });
            try {
              await this.ctx.hubManager.bridgeCidToStore(
                hubEntry,
                hubStat.cid,
                ctx.store,
                ...(signal ? [{ signal }] : []),
              );
              const bundleEntry = await inspectBundleEntry(
                ctx.store,
                hubStat.cid,
                {
                  ...(signal ? { signal } : {}),
                },
              );
              if (bundleEntry?.entryCid) {
                const entryCidObj = CID.parse(bundleEntry.entryCid);
                const blockBytes = await ctx.store.block.get(
                  bundleEntry.entryCid,
                  signal ? { signal } : undefined,
                );
                const meta = inspectBlockMetadata(entryCidObj, blockBytes);
                if (meta.kind === "file" || meta.kind === "raw") {
                  return {
                    mode: "local",
                    ctx,
                    cid: bundleEntry.entryCid,
                    kind: meta.kind,
                    size: meta.fileSize ?? meta.size,
                    path: hubStat.path,
                    swarm: hubEntry.url,
                    offset,
                    limit,
                    raw,
                    entryFile: bundleEntry.entryFile,
                    title: bundleEntry.title,
                  };
                }
              }
            } catch {
              // Fall through to original IS_DIRECTORY error after cleanup.
            }
            await this.ctx.finishSwarmContext(ctx);
          }
        }
        throw hubErr;
      }
    }

    const ctx = await this.ctx.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      let stat: SwarmFsStatResult;
      if (resolved.mode === "cid") {
        stat = await statDirectCidPath(
          ctx,
          resolved.rootCid,
          resolved.subpath,
          {
            ...(resolved.swarmHint !== undefined
              ? { swarmHint: resolved.swarmHint }
              : {}),
          },
        );
      } else {
        stat = await statSwarmFsPath(ctx, resolved.url, resolved.path, {
          mode: "local-first",
          ...defined({ forceRefresh: refresh }),
        });
      }

      if (stat.kind === "directory") {
        if (unwrapBundleEntry && stat.isBundle && stat.cid) {
          const bundleEntry = await inspectBundleEntry(ctx.store, stat.cid, {
            ...(signal ? { signal } : {}),
          });
          if (bundleEntry?.entryCid) {
            const entryCidObj = CID.parse(bundleEntry.entryCid);
            const blockBytes = await ctx.store.block.get(
              bundleEntry.entryCid,
              signal ? { signal } : undefined,
            );
            const meta = inspectBlockMetadata(entryCidObj, blockBytes);
            if (meta.kind === "directory") {
              throw new HostError(
                `Bundle entry "${bundleEntry.entryFile}" is a directory. Use "ipab fs ls ${resolved.displayTarget}" to list entries.`,
                1,
                "IS_DIRECTORY",
                "state",
              );
            }
            if ((meta.kind === "cbor" || meta.kind === "other") && !raw) {
              throw new HostError(
                `Target is a ${meta.kind} IPLD block, not a UnixFS file. Pass --raw to output raw block bytes.`,
                1,
                "NOT_A_FILE",
                "state",
              );
            }
            return {
              mode: "local",
              ctx,
              cid: bundleEntry.entryCid,
              kind: meta.kind,
              size: meta.fileSize ?? meta.size,
              path: stat.path,
              swarm: stat.swarm,
              offset,
              limit,
              raw,
              entryFile: bundleEntry.entryFile,
              title: bundleEntry.title,
            };
          }
        }
        throw new HostError(
          `Target is a directory. Use "ipab fs ls ${resolved.displayTarget}" to list entries.`,
          1,
          "IS_DIRECTORY",
          "state",
        );
      }
      if ((stat.kind === "cbor" || stat.kind === "other") && !raw) {
        throw new HostError(
          `Target is a ${stat.kind} IPLD block, not a UnixFS file. Pass --raw to output raw block bytes.`,
          1,
          "NOT_A_FILE",
          "state",
        );
      }
      if (!stat.cid) {
        throw new HostError(
          `Target "${resolved.displayTarget}" has no content CID.`,
          1,
          "NOT_FOUND",
          "state",
        );
      }

      // Compute exact byte size for file/raw/cbor/other blocks.
      const cidObj = CID.parse(stat.cid);
      const blockBytes = await ctx.store.block.get(stat.cid);
      const meta = inspectBlockMetadata(cidObj, blockBytes);
      const exactSize = meta.fileSize ?? meta.size;

      return {
        mode: "local",
        ctx,
        cid: stat.cid,
        kind: stat.kind,
        size: exactSize,
        path: stat.path,
        swarm: stat.swarm,
        offset,
        limit,
        raw,
      };
    } catch (cause) {
      await this.ctx.finishSwarmContext(ctx);
      throw cause;
    }
  }

  async handleSwarmFsCatStream(
    body: Record<string, unknown>,
    response: ServerResponse,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<void> {
    const resolved = await this.resolveFsCat(body, diagnostic, signal);
    if (resolved.mode === "hub") {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-ipab-cid": resolved.cid,
        "x-ipab-kind": resolved.kind,
        "x-ipab-size": String(resolved.size),
        "x-ipab-path": encodeURIComponent(resolved.path),
        "x-ipab-swarm": encodeURIComponent(resolved.swarm),
        "x-ipab-seq": String(resolved.seq),
        "x-ipab-head-cid": resolved.headCid,
        ...(resolved.offline ? { "x-ipab-offline": "true" } : {}),
      });
      if (!response.writableEnded && !signal.aborted) {
        if (resolved.bytes.byteLength > 0) {
          response.write(resolved.bytes);
        }
        response.end();
      }
      return;
    }
    try {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-ipab-cid": resolved.cid,
        "x-ipab-kind": resolved.kind,
        "x-ipab-size": String(resolved.size),
        "x-ipab-path": encodeURIComponent(resolved.path),
        "x-ipab-swarm": resolved.swarm
          ? encodeURIComponent(resolved.swarm)
          : "",
        ...(resolved.entryFile
          ? { "x-ipab-entry-file": encodeURIComponent(resolved.entryFile) }
          : {}),
        ...(resolved.title
          ? { "x-ipab-title": encodeURIComponent(resolved.title) }
          : {}),
      });

      for await (const chunk of readCatStream(
        resolved.ctx.store,
        resolved.cid,
        resolved.kind,
        {
          offset: resolved.offset,
          ...(resolved.limit !== undefined ? { limit: resolved.limit } : {}),
          signal,
        },
      )) {
        if (response.writableEnded || signal.aborted) break;
        if (!response.write(chunk)) {
          try {
            await once(response, "drain", { signal });
          } catch (cause) {
            if (cause instanceof Error && cause.name === "AbortError") break;
            throw cause;
          }
        }
      }
      if (!response.writableEnded && !signal.aborted) {
        response.end();
      }
    } finally {
      await this.ctx.finishSwarmContext(resolved.ctx);
    }
  }

  async handleSwarmFsLs(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const kind = optionalString(body, "kind") ?? "fs";
    const refresh = optionalBoolean(body, "refresh");
    const ctx = await this.ctx.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      if (kind !== "fs") {
        const swarm = requireSwarmParam(body);
        const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);
        if (resolvedSwarmTarget.kind === "hub") {
          const hubAlias = resolvedSwarmTarget.entry.alias;
          if (kind === "register") {
            return await this.ctx.hubManager.listBindings(hubAlias, {
              ...(refresh !== undefined ? { refresh } : {}),
            });
          }
          if (kind === "templates") {
            const items = await this.ctx.hubManager.withVerifiedCatalogSession(
              hubAlias,
              { ...(refresh !== undefined ? { refresh } : {}) },
              (session) => listHubTemplates(session),
            );
            return { items, alias: hubAlias };
          }
          if (kind === "skills") {
            const names = optionalStringArray(body, "names") ?? [];
            const agents = optionalStringArray(body, "agents") ?? [];
            const { discovered, typeSkills } =
              await this.ctx.hubManager.withVerifiedCatalogSession(
                hubAlias,
                { ...(refresh !== undefined ? { refresh } : {}) },
                async (session) => {
                  const [globalSkills, typedSkills] = await Promise.all([
                    listHubGlobalSkills(session, names),
                    listHubTypeSkills(session),
                  ]);
                  return { discovered: globalSkills, typeSkills: typedSkills };
                },
              );
            const planned = await planSwarmSkillsReadOnly({
              swarm: resolvedSwarmTarget.entry.url,
              discovered,
              options: {
                sync: false,
                names,
                agents,
                overrideExisting: false,
                dryRun: false,
              },
              env: ctx.env,
            });
            return {
              swarm: planned.result.swarm,
              installer: planned.result.installer,
              agents: planned.result.agents,
              dryRun: planned.result.dryRun,
              items: planned.result.items,
              typeSkills,
              orphaned: planned.result.orphaned,
              results: planned.result.results,
              ok: planned.result.ok,
            };
          }
          throw new HostError(
            `Operation "${kind}" listing is not supported on Remote Hub Swarms yet.`,
            1,
            "UNSUPPORTED_OPERATION",
            "hub",
          );
        }
        const url = resolvedSwarmTarget.url;
        if (kind === "templates") {
          const items = await swarmTemplates(ctx, url);
          const alias =
            this.ctx.state.allSwarms().find((entry) => entry.cid === url)
              ?.alias ?? null;
          return { items, alias };
        }
        if (kind === "register") {
          const items = await swarmRegistrations(ctx, url);
          const alias =
            this.ctx.state.allSwarms().find((entry) => entry.cid === url)
              ?.alias ?? null;
          return { items, alias };
        }
        if (kind === "skills") {
          const names = optionalStringArray(body, "names") ?? [];
          const agents = optionalStringArray(body, "agents") ?? [];
          const managed = await manageSkills(ctx, url, {
            sync: false,
            names,
            agents,
            overrideExisting: false,
            dryRun: false,
            yes: false,
            tty: false,
            confirm: () => Promise.resolve(false),
            preview: (text) => {
              diagnostic(text);
            },
          });
          const typeSkills = await swarmTypeSkills(ctx, url, {
            mode: "local-first",
            ...defined({ forceRefresh: refresh }),
          });
          return {
            swarm: managed.swarm,
            installer: managed.installer,
            agents: managed.agents,
            dryRun: managed.dryRun,
            items: managed.items,
            typeSkills,
            orphaned: managed.orphaned,
            results: managed.results,
            ok: managed.ok,
          };
        }
      }
      const resolved = await this.resolveFsReadRequest(body, {
        allowTrailingSlash: true,
        allowEmpty: true,
      });
      const recursive = optionalBoolean(body, "recursive") ?? false;
      const all = optionalBoolean(body, "all") ?? false;
      if (resolved.mode === "swarm" && resolved.target.kind === "hub") {
        return await this.ctx.hubManager.fsLs(resolved.target.entry.alias, {
          path: resolved.path,
          recursive,
          all,
          ...(refresh !== undefined ? { refresh } : {}),
        });
      }
      if (resolved.mode === "cid") {
        return await listDirectCidPath(
          ctx,
          resolved.rootCid,
          resolved.subpath,
          {
            recursive,
            all,
            ...(resolved.swarmHint !== undefined
              ? { swarmHint: resolved.swarmHint }
              : {}),
          },
        );
      }
      return await listSwarmFsPath(ctx, resolved.url, resolved.path, {
        recursive,
        all,
        mode: "local-first",
        ...defined({ forceRefresh: refresh }),
      });
    } finally {
      await this.ctx.finishSwarmContext(ctx);
    }
  }

  async handleSwarmFsStat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const kind = optionalString(body, "kind") ?? "fs";
    const refresh = optionalBoolean(body, "refresh");
    const ctx = await this.ctx.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      if (kind !== "fs") {
        const swarm = requireSwarmParam(body);
        const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);
        if (kind === "template") {
          const name = requireString(body, "name");
          const includeTree = optionalBoolean(body, "includeTree") ?? true;
          if (resolvedSwarmTarget.kind === "hub") {
            return await this.ctx.hubManager.withVerifiedCatalogSession(
              resolvedSwarmTarget.entry.alias,
              { ...(refresh !== undefined ? { refresh } : {}) },
              (session) => showHubTemplate(session, name, includeTree),
            );
          }
          const url = resolvedSwarmTarget.url;
          const item = (await swarmTemplates(ctx, url, name))[0]!;
          const tree = includeTree
            ? await templateOutputTree(ctx.store, item.templateCid)
            : undefined;
          const alias =
            this.ctx.state.allSwarms().find((entry) => entry.cid === url)
              ?.alias ?? null;
          return { item, ...(tree !== undefined ? { tree } : {}), alias };
        }
        if (kind === "skill") {
          const ref = requireString(body, "ref");
          const refreshOption = defined({ forceRefresh: refresh });
          const named = parseNameReference(ref);
          let targetSwarmResult = resolvedSwarmTarget;
          let schemaCid: string;
          let resolvedFrom: "uri" | "local" | "schema" | "content";
          let contentCid: string | undefined;
          let reference: string | undefined;
          let association:
            Awaited<ReturnType<typeof swarmTypeSkill>> | undefined;

          const lookupTypeSkillOnTarget = async (
            target: typeof resolvedSwarmTarget,
            resolvedSchemaCid: string,
          ) => {
            if (target.kind === "hub") {
              return await this.ctx.hubManager.withVerifiedCatalogSession(
                target.entry.alias,
                { ...(refresh !== undefined ? { refresh } : {}) },
                (session) => resolveHubTypeSkill(session, resolvedSchemaCid),
              );
            }
            return await swarmTypeSkill(ctx, target.url, resolvedSchemaCid, {
              mode: "local-first",
              ...refreshOption,
            });
          };

          if (named) {
            targetSwarmResult = named.swarm
              ? await this.resolveTargetSwarm(named.swarm)
              : resolvedSwarmTarget;
            reference = ref;
            resolvedFrom = "uri";
            if (targetSwarmResult.kind === "hub") {
              const hubAlias = targetSwarmResult.entry.alias;
              const resolved = await this.ctx.hubManager.resolvePath(
                hubAlias,
                named.name,
                { ...(refresh !== undefined ? { refresh } : {}) },
              );
              contentCid = resolved.cid;
              const inspected =
                await this.ctx.hubManager.withVerifiedCatalogSession(
                  hubAlias,
                  { ...(refresh !== undefined ? { refresh } : {}) },
                  async (session) => {
                    const bundle = await openBundle(CID.parse(contentCid!), {
                      resolveCid: (key) =>
                        session.store.block.get(key.toString()),
                    });
                    const found = await resolveHubTypeSkill(
                      session,
                      bundle.schemaKey,
                    );
                    return { schemaCid: bundle.schemaKey, association: found };
                  },
                );
              schemaCid = inspected.schemaCid;
              association = inspected.association;
            } else {
              const resolved = await resolveReference(
                ctx,
                ref,
                targetSwarmResult.url,
                (localRef) => this.ctx.state.resolve(localRef),
                false,
                "local-first",
              );
              contentCid = resolved.cid;
              const bundle = await openBundle(CID.parse(contentCid), {
                resolveCid: (key) => ctx.store.block.get(key.toString()),
              });
              schemaCid = bundle.schemaKey;
              association = await lookupTypeSkillOnTarget(
                targetSwarmResult,
                schemaCid,
              );
            }
          } else {
            const localInput = await resolveLocalBundleInput(ref);
            if (localInput) {
              const store = await this.ctx.getStore();
              const session = `skills-show:${randomUUID()}`;
              const owner = await Ownership.create(
                this.ctx.state,
                store,
                `skills-show:${randomUUID()}`,
                session,
              );
              try {
                const root = await snapshotLocalBundle(
                  localInput,
                  owner,
                  session,
                  {
                    diagnostic: (text) => {
                      diagnostic(text);
                    },
                  },
                );
                contentCid = root;
                const bundle = await openBundle(CID.parse(contentCid), {
                  resolveCid: (key) => store.block.get(key.toString()),
                });
                schemaCid = bundle.schemaKey;
                resolvedFrom = "local";
                association = await lookupTypeSkillOnTarget(
                  targetSwarmResult,
                  schemaCid,
                );
              } finally {
                await owner.release();
              }
            } else {
              const resolved = this.ctx.state.resolve(schemaAlias(ref));
              const parsedCid = CID.parse(resolved);
              const isSchemaCid =
                parsedCid.code === 0x71 && parsedCid.multihash.code === 0x12;
              schemaCid = resolved;
              resolvedFrom = "schema";
              if (isSchemaCid) {
                association = await lookupTypeSkillOnTarget(
                  targetSwarmResult,
                  resolved,
                );
              } else if (targetSwarmResult.kind === "hub") {
                contentCid = resolved;
                resolvedFrom = "content";
                const inspected =
                  await this.ctx.hubManager.withVerifiedCatalogSession(
                    targetSwarmResult.entry.alias,
                    { ...(refresh !== undefined ? { refresh } : {}) },
                    async (session) => {
                      const resolveCid = async (key: CID) => {
                        try {
                          return await ctx.store.block.get(key.toString());
                        } catch {
                          return await session.store.block.get(key.toString());
                        }
                      };
                      const bundle = await openBundle(CID.parse(resolved), {
                        resolveCid,
                      });
                      const found = await resolveHubTypeSkill(
                        session,
                        bundle.schemaKey,
                      );
                      return {
                        schemaCid: bundle.schemaKey,
                        association: found,
                      };
                    },
                  );
                schemaCid = inspected.schemaCid;
                association = inspected.association;
              } else {
                const refResolved = await resolveReference(
                  ctx,
                  resolved,
                  targetSwarmResult.url,
                  (localRef) => this.ctx.state.resolve(localRef),
                  false,
                  "local-first",
                );
                const bundle = await openBundle(CID.parse(refResolved.cid), {
                  resolveCid: (key) => ctx.store.block.get(key.toString()),
                });
                schemaCid = bundle.schemaKey;
                contentCid = refResolved.cid;
                resolvedFrom = "content";
                association = await lookupTypeSkillOnTarget(
                  targetSwarmResult,
                  schemaCid,
                );
              }
            }
          }
          const targetSwarmUrl = targetSwarmResult.url;
          if (!association) {
            throw new HostError(
              `No Skill associated with Schema ${schemaCid} in Swarm ${targetSwarmUrl}. Associate one with: ipab skill set SKILL --schema ${schemaCid}`,
              1,
              "SKILL_NOT_FOUND",
              "state",
            );
          }
          return {
            swarm: targetSwarmUrl,
            schemaCid,
            resolvedFrom,
            ...(contentCid ? { contentCid } : {}),
            ...(reference ? { reference } : {}),
            name: association.name,
            cid: association.cid,
            identity: association.identity,
            description: association.description,
          };
        }
      }
      const resolved = await this.resolveFsReadRequest(body, {
        allowTrailingSlash: true,
        allowEmpty: true,
      });
      if (resolved.mode === "swarm" && resolved.target.kind === "hub") {
        const hubStat = await this.ctx.hubManager.fsStat(
          resolved.target.entry.alias,
          {
            path: resolved.path,
            ...(refresh !== undefined ? { refresh } : {}),
          },
        );
        if (hubStat.kind === "directory" && hubStat.isBundle && hubStat.cid) {
          const bundleMeta = await inspectBundleEntry(ctx.store, hubStat.cid);
          if (bundleMeta?.kind === "bundle") {
            return {
              ...hubStat,
              entryFile: bundleMeta.entryFile,
              title: bundleMeta.title,
            };
          }
        }
        return hubStat;
      }
      const statResult =
        resolved.mode === "cid"
          ? await statDirectCidPath(ctx, resolved.rootCid, resolved.subpath, {
              ...(resolved.swarmHint !== undefined
                ? { swarmHint: resolved.swarmHint }
                : {}),
            })
          : await statSwarmFsPath(ctx, resolved.url, resolved.path, {
              mode: "local-first",
              ...defined({ forceRefresh: refresh }),
            });
      if (
        statResult.kind === "directory" &&
        statResult.isBundle &&
        statResult.cid
      ) {
        const bundleMeta = await inspectBundleEntry(ctx.store, statResult.cid);
        if (bundleMeta?.kind === "bundle") {
          return {
            ...statResult,
            entryFile: bundleMeta.entryFile,
            title: bundleMeta.title,
          };
        }
      }
      return statResult;
    } finally {
      await this.ctx.finishSwarmContext(ctx);
    }
  }

  async resolvePublishSourceUriWithRetention(
    source: string,
    defaultSwarm: string,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
    options?: { readonly retain?: boolean },
  ): Promise<{
    readonly source: string;
    readonly release?: () => Promise<void>;
  }> {
    const named = parseNameReference(source);
    if (!named) return { source };
    signal.throwIfAborted();
    const sourceSwarmRef = named.swarm ?? defaultSwarm;
    const sourceSwarm = await this.resolveTargetSwarm(sourceSwarmRef);
    signal.throwIfAborted();
    if (sourceSwarm.kind === "hub") {
      const resolved = await this.ctx.hubManager.resolvePath(
        sourceSwarm.entry.alias,
        named.name,
        { signal },
      );
      signal.throwIfAborted();
      const store = await this.ctx.getStore();
      const canRetain =
        Boolean(options?.retain) &&
        typeof store.registerOwnerAsync === "function" &&
        typeof this.ctx.state.saveHold === "function";
      if (canRetain) {
        const session = `bridge:${randomUUID()}`;
        const owner = await Ownership.create(
          this.ctx.state,
          store,
          session,
          session,
        );
        try {
          await this.ctx.hubManager.bridgeCidToStore(
            sourceSwarm.entry,
            resolved.cid,
            store,
            { signal, stageSession: session, owner },
          );
          signal.throwIfAborted();
          return {
            source: resolved.cid,
            release: () => owner.release(),
          };
        } catch (cause) {
          await owner.release().catch(() => {});
          throw cause;
        }
      }
      await this.ctx.hubManager.bridgeCidToStore(
        sourceSwarm.entry,
        resolved.cid,
        store,
        { signal },
      );
      signal.throwIfAborted();
      return { source: resolved.cid };
    }
    const resolvedCid = await this.ctx.withSwarmContext(async (ctx) => {
      const resolved = await resolveReference(
        ctx,
        source,
        sourceSwarm.url,
        (localRef) => this.ctx.state.resolve(localRef),
        true,
        "local-first",
      );
      return resolved.cid;
    }, diagnostic);
    signal.throwIfAborted();
    return { source: resolvedCid };
  }

  async resolvePublishSourceUri(
    source: string,
    defaultSwarm: string,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<string> {
    const resolved = await this.resolvePublishSourceUriWithRetention(
      source,
      defaultSwarm,
      diagnostic,
      signal,
    );
    return resolved.source;
  }

  async resolveBindingAppCid(
    appRaw: string,
    defaultSwarmRef: string,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
    options: {
      readonly owner?: Ownership;
      readonly snapshotSession?: string;
      readonly explicitLocalCid?: string;
    } = {},
  ): Promise<string> {
    if (options.explicitLocalCid) return options.explicitLocalCid;
    const classified = classifyAppReference(appRaw);
    switch (classified.kind) {
      case "builtin":
        return rejectBuiltinAppReference(classified.raw);
      case "invalid":
        throw invalidAppReferenceError(classified.raw);
      case "cid":
      case "ipfs-cid":
        return classified.cid;
      case "ipab-uri":
        return await this.resolvePublishSourceUri(
          classified.raw,
          defaultSwarmRef,
          diagnostic,
          signal,
        );
      case "explicit-local-path": {
        if (!options.owner || !options.snapshotSession) {
          throw new HostError(
            `Local App bundle input "${classified.raw}" cannot be snapshotted without a retention owner.`,
            1,
            "INTERNAL_ERROR",
            "validation",
          );
        }
        const localApp = await resolveLocalBundleInput(classified.raw);
        if (!localApp) {
          throw new HostError(
            `Local App bundle input "${classified.raw}" is invalid.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        return await snapshotLocalBundle(
          localApp,
          options.owner,
          options.snapshotSession,
          {
            signal,
            diagnostic: (text) => {
              diagnostic(text);
            },
          },
        );
      }
      case "bare-app-name": {
        const target = await this.resolveTargetSwarm(defaultSwarmRef);
        const found = await this.ctx.lookupBareAppInSwarm(
          target,
          classified.name,
          {
            signal,
            diagnostic,
            bridgeToStore: false,
            readMode: "active",
          },
        );
        if (found) return found.cid;
        throw this.ctx.bareAppNotFoundError(classified.name, [
          this.ctx.formatSwarmDisplayLabel(target),
        ]);
      }
    }
  }

  async handleSwarmFsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (Object.hasOwn(body, "snapshot"))
      syntax(
        "--snapshot was removed. For a direct binding use ipab fs set NAME --source SOURCE [--expect OLD_CID].",
      );
    const kind = body.kind === undefined ? "fs" : requireString(body, "kind");
    if (!["fs", "template", "register", "skill"].includes(kind))
      syntax(`Unknown binding kind "${kind}".`);
    if (kind === "fs") {
      if (Object.hasOwn(body, "cid") === Object.hasOwn(body, "source"))
        syntax("fs set requires exactly one cid or source.");
      const path = requireString(body, "path");
      normalizeSwarmFsPath(path);
      const hasSource = Object.hasOwn(body, "source");
      const rawSource = hasSource ? requireString(body, "source") : undefined;
      const cidInput = hasSource
        ? undefined
        : exactCid(requireString(body, "cid"));
      const expect = optionalString(body, "expect");
      if (expect !== undefined) exactCid(expect);
      const replace = optionalBoolean(body, "replace");
      if (expect !== undefined && replace)
        syntax("Options expect and replace are mutually exclusive.");
      const validator = optionalString(body, "validator");
      if (hasSource && validator !== undefined)
        syntax(
          "Source bindings validate a Content Bundle; validator is only supported with cid.",
        );
      const swarm = requireSwarmParam(body);
      const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);

      if (hasSource) {
        const prepared = await this.resolvePublishSourceUriWithRetention(
          rawSource!,
          swarm,
          diagnostic,
          signal,
          { retain: true },
        );
        try {
          signal.throwIfAborted();
          if (resolvedSwarmTarget.kind === "hub") {
            const sourceStore = await this.ctx.getStore();
            return await this.ctx.hubManager.fsSet(
              resolvedSwarmTarget.entry.alias,
              {
                path,
                source: prepared.source,
                ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
                ...(replace !== undefined ? { replace } : {}),
                sourceStore,
                signal,
              },
            );
          }
          const url = resolvedSwarmTarget.url;
          return await this.ctx.mutex.run(swarmFsMutexKey(url), () =>
            this.ctx.withSwarmContext(
              (ctx) =>
                bindPublicationSource(ctx, prepared.source, {
                  kind: "fs",
                  swarm: url,
                  name: path,
                  ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
                  ...(replace !== undefined ? { replace } : {}),
                  signal,
                }),
              diagnostic,
            ),
          );
        } finally {
          await prepared.release?.();
        }
      }

      if (resolvedSwarmTarget.kind === "hub") {
        const sourceStore = await this.ctx.getStore();
        return await this.ctx.hubManager.fsSet(
          resolvedSwarmTarget.entry.alias,
          {
            path,
            cid: cidInput!,
            ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
            ...(replace !== undefined ? { replace } : {}),
            sourceStore,
            signal,
          },
        );
      }

      if (validator === "template") {
        const store = await this.ctx.getStore();
        await inspectTemplate(store, cidInput!);
      } else if (validator === "app") {
        const store = await this.ctx.getStore();
        const bundle = await openBundle(CID.parse(cidInput!), {
          resolveCid: (key) => store.block.get(key.toString()),
        });
        if (bundle.schemaKey !== appSchemaCid.toString()) {
          throw new HostError(
            `Expected an App Bundle (${appSchemaCid.toString()}), got ${bundle.schemaKey}.`,
            2,
            "INVALID_APP_BUNDLE",
            "validation",
          );
        }
      } else if (validator === "bundle") {
        const store = await this.ctx.getStore();
        await openBundle(CID.parse(cidInput!), {
          resolveCid: (key) => store.block.get(key.toString()),
        });
      } else if (validator !== undefined) {
        syntax(`Unknown validator "${validator}".`);
      }

      const url = resolvedSwarmTarget.url;
      const tQueue = beginShutdownSpan();
      return this.ctx.mutex.run(swarmFsMutexKey(url), () => {
        signal.throwIfAborted();
        endShutdownSpan(tQueue, {
          operation: "local_fs_set",
          phase: "mutex_wait",
          ok: true,
        });
        return this.ctx.withSwarmContext(
          (ctx) =>
            setSwarmFsPath(ctx, url, path, cidInput!, {
              ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
              ...(replace !== undefined ? { replace } : {}),
              signal,
            }),
          diagnostic,
        );
      });
    }
    const swarm = requireSwarmParam(body);
    const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);

    if (resolvedSwarmTarget.kind === "hub") {
      const hubAlias = resolvedSwarmTarget.entry.alias;
      if (kind === "register") {
        const schemaRaw = requireString(body, "schema");
        const appRaw = requireString(body, "app");
        const argv = optionalStringArray(body, "argv") ?? ["%"];
        const replace = optionalBoolean(body, "replace") ?? false;
        const batchSwarms = optionalStringArray(body, "swarms");
        const schema = this.ctx.state.resolve(schemaAlias(schemaRaw), true);
        const classifiedApp = classifyAppReference(appRaw);
        if (classifiedApp.kind === "builtin") {
          rejectBuiltinAppReference(classifiedApp.raw);
        }
        if (classifiedApp.kind === "invalid") {
          throw invalidAppReferenceError(classifiedApp.raw);
        }
        let owner: Ownership | undefined;
        const sourceStore = await this.ctx.getStore();
        const snapshotPath = async (localPath: string): Promise<string> => {
          const localApp = await resolveLocalBundleInput(localPath);
          if (!localApp) {
            throw new HostError(
              `Local App bundle input "${localPath}" is invalid.`,
              2,
              "VALIDATION_ERROR",
              "validation",
            );
          }
          const session = `register:${randomUUID()}`;
          owner ??= await Ownership.create(
            this.ctx.state,
            sourceStore,
            `register:${randomUUID()}`,
            session,
          );
          return await snapshotLocalBundle(localApp, owner, session, {
            signal,
            diagnostic: (text) => {
              diagnostic(text);
            },
          });
        };
        try {
          const explicitLocalCid =
            classifiedApp.kind === "explicit-local-path"
              ? await snapshotPath(classifiedApp.raw)
              : undefined;
          if (batchSwarms && batchSwarms.length > 0) {
            const associations: unknown[] = [];
            const completed: string[] = [];
            for (const targetRef of batchSwarms) {
              const target = await this.resolveTargetSwarm(targetRef);
              const label =
                target.kind === "hub" ? target.entry.url : target.url;
              try {
                const appCid = await this.resolveBindingAppCid(
                  appRaw,
                  targetRef,
                  diagnostic,
                  signal,
                  {
                    ...(explicitLocalCid !== undefined
                      ? { explicitLocalCid }
                      : {}),
                  },
                );
                if (target.kind === "hub") {
                  const association = await this.ctx.hubManager.setBinding(
                    target.entry.alias,
                    {
                      schemaCid: schema,
                      appCid,
                      argv,
                      replace,
                      sourceStore,
                      signal,
                    },
                  );
                  associations.push(association);
                  this.ctx.invalidateSwarmDirectory(target.entry.url);
                } else {
                  const ctx = await this.ctx.createSwarmContext(diagnostic);
                  try {
                    const association = await this.ctx.mutex.run(
                      swarmFsMutexKey(target.url),
                      () =>
                        setSwarmAssociation(
                          ctx,
                          target.url,
                          createAssociation(schema, appCid, argv),
                          replace,
                        ),
                    );
                    associations.push(association);
                    this.ctx.invalidateSwarmDirectory(target.url);
                  } finally {
                    await this.ctx.finishSwarmContext(ctx);
                  }
                }
                completed.push(label);
              } catch (cause) {
                throw new HostError(
                  `Registry operation failed for ${label}: ${message(cause)}. Completed Swarms: ${completed.length ? completed.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
                  cause instanceof HostError ? cause.exitCode : 1,
                  cause instanceof HostError ? cause.code : "REGISTRY_FAILED",
                  "publication",
                );
              }
            }
            return { associations };
          }
          const appCid = await this.resolveBindingAppCid(
            appRaw,
            swarm,
            diagnostic,
            signal,
            {
              ...(explicitLocalCid !== undefined ? { explicitLocalCid } : {}),
            },
          );
          const association = await this.ctx.hubManager.setBinding(hubAlias, {
            schemaCid: schema,
            appCid,
            argv,
            replace,
            sourceStore,
            signal,
          });
          this.ctx.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
          return association;
        } finally {
          await owner?.release();
        }
      }
      if (kind === "template") {
        const name = requireString(body, "name");
        const source = requireString(body, "source");
        const expect = optionalString(body, "expect");
        const sourceStore = await this.ctx.getStore();
        const result = await setHubTemplate(this.ctx.hubManager, {
          ref: hubAlias,
          selector: name,
          source,
          ...(expect !== undefined ? { expect } : {}),
          sourceStore,
          state: this.ctx.state,
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
        this.ctx.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
        return result;
      }
      if (kind === "skill") {
        const skillRaw = requireString(body, "skill");
        const globalFlag = optionalBoolean(body, "global") ?? false;
        const typesRaw = optionalStringArray(body, "types") ?? [];
        const replace = optionalBoolean(body, "replace") ?? false;
        const types = typesRaw.map((schema) =>
          this.ctx.state.resolve(schemaAlias(schema), true),
        );
        const sourceStore = await this.ctx.getStore();
        let owner: Ownership | undefined;
        let releaseBridge: (() => Promise<void>) | undefined;
        try {
          let skillCid: string;
          if (parseNameReference(skillRaw)) {
            const prepared = await this.resolvePublishSourceUriWithRetention(
              skillRaw,
              swarm,
              diagnostic,
              signal,
              { retain: true },
            );
            skillCid = prepared.source;
            releaseBridge = prepared.release;
          } else {
            const localSkill = await resolveLocalBundleInput(skillRaw);
            if (localSkill) {
              const session = `hub-skills-set:${randomUUID()}`;
              owner = await Ownership.create(
                this.ctx.state,
                sourceStore,
                `hub-skills-set:${randomUUID()}`,
                session,
              );
              skillCid = await snapshotLocalBundle(localSkill, owner, session, {
                signal,
                diagnostic: (text) => {
                  diagnostic(text);
                },
              });
            } else {
              skillCid = this.ctx.state.resolve(skillRaw);
            }
          }
          signal.throwIfAborted();
          const result = await setHubSkill(this.ctx.hubManager, {
            ref: hubAlias,
            skillCid,
            global: globalFlag,
            types,
            replace,
            sourceStore,
            signal,
            diagnostic: (text) => {
              diagnostic(text);
            },
          });
          this.ctx.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
          return result;
        } finally {
          await releaseBridge?.();
          await owner?.release();
        }
      }
      throw new HostError(
        `Operation "${kind}" is not supported on Remote Hub Swarms yet.`,
        1,
        "UNSUPPORTED_OPERATION",
        "hub",
      );
    }

    const url = resolvedSwarmTarget.url;

    if (kind === "template") {
      const name = requireString(body, "name");
      const source = requireString(body, "source");
      const expect = optionalString(body, "expect");
      return this.ctx.mutex.run(swarmFsMutexKey(url), () =>
        this.ctx.withSwarmContext(
          (ctx) => setSwarmTemplate(ctx, url, name, source, expect),
          diagnostic,
        ),
      );
    }

    if (kind === "register") {
      const schemaRaw = requireString(body, "schema");
      const appRaw = requireString(body, "app");
      const argv = optionalStringArray(body, "argv") ?? ["%"];
      const replace = optionalBoolean(body, "replace") ?? false;
      const batchSwarms = optionalStringArray(body, "swarms");
      const schema = this.ctx.state.resolve(schemaAlias(schemaRaw), true);
      const classifiedApp = classifyAppReference(appRaw);
      if (classifiedApp.kind === "builtin") {
        rejectBuiltinAppReference(classifiedApp.raw);
      }
      if (classifiedApp.kind === "invalid") {
        throw invalidAppReferenceError(classifiedApp.raw);
      }
      let owner: Ownership | undefined;
      const sourceStore = await this.ctx.getStore();
      const snapshotPath = async (localPath: string): Promise<string> => {
        const localApp = await resolveLocalBundleInput(localPath);
        if (!localApp) {
          throw new HostError(
            `Local App bundle input "${localPath}" is invalid.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        const session = `register:${randomUUID()}`;
        owner ??= await Ownership.create(
          this.ctx.state,
          sourceStore,
          `register:${randomUUID()}`,
          session,
        );
        return await snapshotLocalBundle(localApp, owner, session, {
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      };
      try {
        const explicitLocalCid =
          classifiedApp.kind === "explicit-local-path"
            ? await snapshotPath(classifiedApp.raw)
            : undefined;
        if (batchSwarms && batchSwarms.length > 0) {
          const associations: unknown[] = [];
          const completed: string[] = [];
          for (const targetRef of batchSwarms) {
            const target = await this.resolveTargetSwarm(targetRef);
            const targetLabel =
              target.kind === "hub" ? target.entry.url : target.url;
            try {
              const appCid = await this.resolveBindingAppCid(
                appRaw,
                targetRef,
                diagnostic,
                signal,
                {
                  ...(explicitLocalCid !== undefined
                    ? { explicitLocalCid }
                    : {}),
                },
              );
              if (target.kind === "hub") {
                const association = await this.ctx.hubManager.setBinding(
                  target.entry.alias,
                  {
                    schemaCid: schema,
                    appCid,
                    argv,
                    replace,
                    sourceStore,
                    signal,
                  },
                );
                associations.push(association);
                this.ctx.invalidateSwarmDirectory(target.entry.url);
              } else {
                const ctx = await this.ctx.createSwarmContext(diagnostic);
                try {
                  const association = await this.ctx.mutex.run(
                    swarmFsMutexKey(target.url),
                    () =>
                      setSwarmAssociation(
                        ctx,
                        target.url,
                        createAssociation(schema, appCid, argv),
                        replace,
                      ),
                  );
                  associations.push(association);
                  this.ctx.invalidateSwarmDirectory(target.url);
                } finally {
                  await this.ctx.finishSwarmContext(ctx);
                }
              }
              completed.push(targetLabel);
            } catch (cause) {
              throw new HostError(
                `Registry operation failed for ${targetLabel}: ${message(cause)}. Completed Swarms: ${completed.length ? completed.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
                cause instanceof HostError ? cause.exitCode : 1,
                cause instanceof HostError ? cause.code : "REGISTRY_FAILED",
                "publication",
              );
            }
          }
          return { associations };
        }
        const appCid = await this.resolveBindingAppCid(
          appRaw,
          url,
          diagnostic,
          signal,
          {
            ...(explicitLocalCid !== undefined ? { explicitLocalCid } : {}),
          },
        );
        const association = await this.ctx.mutex.run(swarmFsMutexKey(url), () =>
          this.ctx.withSwarmContext(
            (ctx) =>
              setSwarmAssociation(
                ctx,
                url,
                createAssociation(schema, appCid, argv),
                replace,
              ),
            diagnostic,
          ),
        );
        this.ctx.invalidateSwarmDirectory(url);
        return association;
      } finally {
        await owner?.release();
      }
    }

    if (kind === "skill") {
      const skillRaw = requireString(body, "skill");
      const globalFlag = optionalBoolean(body, "global") ?? false;
      const typesRaw = optionalStringArray(body, "types") ?? [];
      const replace = optionalBoolean(body, "replace") ?? false;
      const types = typesRaw.map((schema) =>
        this.ctx.state.resolve(schemaAlias(schema), true),
      );
      return this.ctx.mutex.run(swarmFsMutexKey(url), () =>
        this.ctx.withSwarmContext(async (ctx) => {
          const localSkill = !parseNameReference(skillRaw)
            ? await resolveLocalBundleInput(skillRaw)
            : undefined;
          let owner: Ownership | undefined;
          try {
            let skillCid: string;
            if (localSkill) {
              const store = await this.ctx.getStore();
              const session = `skills-set:${randomUUID()}`;
              owner = await Ownership.create(
                this.ctx.state,
                store,
                `skills-set:${randomUUID()}`,
                session,
              );
              skillCid = await snapshotLocalBundle(localSkill, owner, session, {
                diagnostic: (text) => {
                  diagnostic(text);
                },
              });
            } else if (parseNameReference(skillRaw)) {
              skillCid = (
                await resolveReference(
                  ctx,
                  skillRaw,
                  url,
                  (ref) => this.ctx.state.resolve(ref),
                  false,
                )
              ).cid;
            } else {
              skillCid = this.ctx.state.resolve(skillRaw);
            }
            const result = await setSwarmSkill(ctx, url, {
              skillCid,
              global: globalFlag,
              types,
              replace,
            });
            this.ctx.invalidateSwarmDirectory(url);
            return result;
          } finally {
            await owner?.release();
          }
        }, diagnostic),
      );
    }

    return syntax(`Unknown binding kind "${kind}".`);
  }

  async handleSwarmFsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const swarm = requireSwarmParam(body);
    const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);
    const kind = optionalString(body, "kind") ?? "fs";

    if (resolvedSwarmTarget.kind === "hub") {
      if (kind === "fs") {
        const path = requireString(body, "path");
        const expect = optionalString(body, "expect");
        return await this.ctx.hubManager.fsRm(resolvedSwarmTarget.entry.alias, {
          path,
          ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
        });
      }
      if (kind === "register") {
        const schemaRaw = requireString(body, "schema");
        const schema = this.ctx.state.resolve(schemaAlias(schemaRaw), true);
        const res = await this.ctx.hubManager.removeBinding(
          resolvedSwarmTarget.entry.alias,
          { schemaCid: schema },
        );
        this.ctx.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
        return res;
      }
      if (kind === "template") {
        const name = requireString(body, "name");
        const expect = requireString(body, "expect");
        const res = await removeHubTemplate(this.ctx.hubManager, {
          ref: resolvedSwarmTarget.entry.alias,
          selector: name,
          expect,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
        this.ctx.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
        return res;
      }
      if (kind === "skill") {
        const globalName = optionalString(body, "globalName");
        const typesRaw = optionalStringArray(body, "types") ?? [];
        const types = typesRaw.map((schema) =>
          this.ctx.state.resolve(schemaAlias(schema), true),
        );
        const res = await removeHubSkill(this.ctx.hubManager, {
          ref: resolvedSwarmTarget.entry.alias,
          ...(globalName !== undefined ? { globalName } : {}),
          types,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
        this.ctx.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
        return res;
      }
      throw new HostError(
        `Operation "${kind}" removal is not supported on Remote Hub Swarms yet.`,
        1,
        "UNSUPPORTED_OPERATION",
        "hub",
      );
    }

    const url = resolvedSwarmTarget.url;

    if (kind === "template") {
      const name = requireString(body, "name");
      const expect = requireString(body, "expect");
      return this.ctx.mutex.run(swarmFsMutexKey(url), () =>
        this.ctx.withSwarmContext(
          (ctx) => removeSwarmTemplate(ctx, url, name, expect),
          diagnostic,
        ),
      );
    }

    if (kind === "register") {
      const schemaRaw = requireString(body, "schema");
      const schema = this.ctx.state.resolve(schemaAlias(schemaRaw), true);
      return this.ctx.mutex.run(swarmFsMutexKey(url), () =>
        this.ctx.withSwarmContext(async (ctx) => {
          const removed = await removeSwarmAssociation(ctx, url, schema);
          this.ctx.invalidateSwarmDirectory(url);
          return { removed };
        }, diagnostic),
      );
    }

    if (kind === "skill") {
      const globalName = optionalString(body, "globalName");
      const typesRaw = optionalStringArray(body, "types") ?? [];
      const types = typesRaw.map((schema) =>
        this.ctx.state.resolve(schemaAlias(schema), true),
      );
      return this.ctx.mutex.run(swarmFsMutexKey(url), () =>
        this.ctx.withSwarmContext(async (ctx) => {
          const removed = await removeSwarmSkill(ctx, url, {
            ...(globalName !== undefined ? { globalName } : {}),
            types,
          });
          this.ctx.invalidateSwarmDirectory(url);
          return removed;
        }, diagnostic),
      );
    }

    const path = requireString(body, "path");
    const expect = optionalString(body, "expect");
    return this.ctx.mutex.run(swarmFsMutexKey(url), () =>
      this.ctx.withSwarmContext(
        (ctx) =>
          removeSwarmFsPath(ctx, url, path, {
            ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
          }),
        diagnostic,
      ),
    );
  }

  async handleSwarmSearch(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const swarmsParam = optionalStringArray(body, "swarms");
    const singleSwarm = optionalString(body, "swarm");
    if (!swarmsParam?.length && (!singleSwarm || !singleSwarm.trim())) {
      syntax(
        "Explicit swarm parameter is required; daemon has no implicit current swarm.",
      );
    }
    const candidateRefs = swarmsParam?.length
      ? swarmsParam
      : [singleSwarm!.trim()];

    const q = validateSearchQuery(body.q);
    const prefix = optionalString(body, "prefix");
    const kind = optionalString(body, "kind") as
      "all" | "bundle" | "dir" | "file" | undefined;
    const schemaCid = optionalString(body, "schemaCid");
    const limitRaw = body.limit;
    const offsetRaw = body.offset;
    const limit =
      limitRaw === undefined
        ? undefined
        : typeof limitRaw === "number"
          ? limitRaw
          : typeof limitRaw === "string"
            ? /^\d+$/.test(limitRaw)
              ? Number(limitRaw)
              : Number.NaN
            : syntax('Field "limit" must be a number.');
    const offset =
      offsetRaw === undefined
        ? undefined
        : typeof offsetRaw === "number"
          ? offsetRaw
          : typeof offsetRaw === "string"
            ? /^\d+$/.test(offsetRaw)
              ? Number(offsetRaw)
              : Number.NaN
            : syntax('Field "offset" must be a number.');
    const refresh = optionalBoolean(body, "refresh");

    const resolvedHubs = new Map<string, HubSwarmEntry>();
    const nonHubRefs: string[] = [];
    for (const ref of candidateRefs) {
      const hubEntry = await this.ctx.hubManager.resolve(ref);
      if (hubEntry) {
        resolvedHubs.set(ref, hubEntry);
      } else {
        nonHubRefs.push(ref);
      }
    }

    const searchOptions: Parameters<typeof searchNames>[3] = {};
    if (prefix !== undefined) searchOptions.prefix = prefix;
    if (kind !== undefined) searchOptions.kind = kind;
    if (schemaCid !== undefined) searchOptions.schemaCid = schemaCid;
    if (limit !== undefined) searchOptions.limit = limit;
    if (offset !== undefined) searchOptions.offset = offset;

    if (resolvedHubs.size === 0) {
      const allRegistered = this.ctx.state.allSwarms();
      const scope = candidateRefs.map((ref) => {
        const url = this.ctx.state.resolveSwarm(ref);
        const found = allRegistered.find((entry) => entry.cid === url);
        return found
          ? {
              cid: found.cid,
              alias: found.alias,
              ...(found.local ? { local: true as const } : {}),
            }
          : { cid: url, alias: null };
      });
      const ctx = await this.ctx.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
      });
      try {
        return Object.keys(searchOptions).length
          ? await searchNames(ctx, q, scope, searchOptions)
          : await searchNames(ctx, q, scope);
      } finally {
        await this.ctx.finishSwarmContext(ctx);
      }
    }

    const validated = validateSearchParams({ q, ...searchOptions });
    const allRegistered = this.ctx.state.allSwarms();
    const matches: Array<{
      swarm: string;
      alias: string | null;
      name: string;
      reference: string;
      targetCid: string;
      kind?: "bundle" | "dir" | "file";
      bundle?: {
        title: string;
        description: string;
        schemaCid: string;
      };
    }> = [];
    const searched: Array<Record<string, unknown>> = [];

    if (nonHubRefs.length > 0) {
      const scope = nonHubRefs.map((ref) => {
        const url = this.ctx.state.resolveSwarm(ref);
        const found = allRegistered.find((entry) => entry.cid === url);
        return found
          ? {
              cid: found.cid,
              alias: found.alias,
              ...(found.local ? { local: true as const } : {}),
            }
          : { cid: url, alias: null };
      });
      const ctx = await this.ctx.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
      });
      try {
        const localRes = Object.keys(searchOptions).length
          ? await searchNames(ctx, q, scope, searchOptions)
          : await searchNames(ctx, q, scope);
        matches.push(...localRes.matches);
        searched.push(...localRes.swarms);
      } finally {
        await this.ctx.finishSwarmContext(ctx);
      }
    }

    for (const ref of candidateRefs) {
      const hubEntry = resolvedHubs.get(ref);
      if (!hubEntry) continue;
      const hubRes = await this.ctx.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        async ({ store, fsRootCid, source, prefetchBlocks }) => {
          const freshEntry =
            (await this.ctx.hubManager.resolve(hubEntry.alias)) ?? hubEntry;
          const indexKey = hubSearchIndexKey(freshEntry);
          const rootStr = fsRootCid.toV1().toString();
          await indexV7UnixfsSwarm(this.ctx.state, store, indexKey, rootStr, {
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            ...(signal ? { signal } : {}),
            ...(prefetchBlocks ? { prefetchBlocks } : {}),
          });
          const queryResult = queryLocalSearchIndex(
            this.ctx.state,
            indexKey,
            validated,
          );
          if (!queryResult) {
            throw new HostError("Hub Swarm search index is unavailable.");
          }
          return {
            entry: freshEntry,
            rootStr,
            source,
            queryResult,
          };
        },
        ...(refresh !== undefined ? [{ refresh }] : []),
      );
      searched.push({
        configUrl: hubRes.entry.url,
        source: hubRes.source === "network" ? "network" : "cache",
        root: hubRes.rootStr,
        valueCid: hubRes.entry.lastHeadCid ?? hubRes.rootStr,
        verifiedAt: hubRes.queryResult.indexedAt,
        headCid: hubRes.queryResult.headCid,
        indexedAt: hubRes.queryResult.indexedAt,
        offset: hubRes.queryResult.offset,
        limit: hubRes.queryResult.limit,
        total: hubRes.queryResult.total,
        hasMore: hubRes.queryResult.hasMore,
        nextOffset: hubRes.queryResult.nextOffset,
      });
      for (const item of hubRes.queryResult.matches) {
        matches.push({
          swarm: hubRes.entry.url,
          alias: hubRes.entry.alias,
          name: item.path,
          reference: formatNameReference(hubRes.entry.alias, item.path),
          targetCid: item.cid,
          kind: item.kind,
          ...(item.bundle ? { bundle: item.bundle } : {}),
        });
      }
    }

    return { matches, swarms: searched };
  }

  async handleSwarmGovernance(
    action: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    switch (action) {
      case "profile": {
        const swarm = optionalString(body, "swarm");
        if (swarm) throw retiredLegacySwarmError("swarm profile");
        const ctx = await this.ctx.createSwarmContext(diagnostic, {
          includeSecrets: false,
        });
        try {
          const name = optionalString(body, "name");
          const description = optionalString(body, "description");
          const updated = await updateAccountProfile(
            ctx,
            defined({ name, description }),
          );
          this.ctx.onSwarmChange?.();
          return updated;
        } finally {
          await this.ctx.finishSwarmContext(ctx);
        }
      }
      default:
        throw new HostError(
          `Unknown swarm governance action "${action}".`,
          2,
          "UNKNOWN_ACTION",
          "swarm",
        );
    }
  }
}
