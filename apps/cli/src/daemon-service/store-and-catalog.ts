import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { CID } from "multiformats/cid";
import {
  ContentBundleError,
  decodeSchema,
  openBundle,
  type BundleCardPreview,
} from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { initApp } from "../app-authoring.js";
import { schemaAlias } from "../app-definition.js";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "../app-reference.js";
import { assembleBundle } from "../assembly.js";
import {
  buildBundle,
  importBundle,
  inspectBundle,
  nodeError,
  resolveLocalBundleInput,
  snapshotLocalBundle,
} from "../authoring.js";
import { isBuiltinReference, parseBuiltinUri } from "../builtin-uri.js";
import {
  isLocalSwarm,
  LOCAL_SWARM_ALIAS,
  type ConfigKey,
  type ConfigValue,
} from "../config.js";
import type { DaemonHubManager } from "../daemon-hub.js";
import {
  DAEMON_API_PREVIEW_SCOPE_ID,
  type BundleCardPreviewCache,
} from "../daemon-preview-assets.js";
import { HostError, message, syntax } from "../errors.js";
import { exportFsTarget } from "../fs-export.js";
import { Ownership } from "../history.js";
import type { HubSwarmEntry } from "../hub-store.js";
import { parseNameReference, templateName } from "../name-reference.js";
import { exactCid, type State } from "../state.js";
import {
  removeSwarmApp,
  resolveReference,
  resolveTemplateSelector,
  setSwarmApp,
  swarmAssociation,
  type InProcessKeyedMutex,
  type SwarmContext,
} from "../swarm.js";
import {
  createHubDirectorySource,
  createLocalDirectorySource,
  type AppCompactSummary,
  type AppInspectResult,
  type AppsDirectoryListResult,
  type BindingInspectResult,
  type BindingsDirectoryListResult,
  type SchemaSummary,
  type SwarmDirectoryAggregator,
  type TypeSkillSummary,
} from "../swarm-directory.js";
import { parseFsReadTarget, type SwarmFsStatResult } from "../swarm-fs-core.js";
import { statDirectCidPath, statSwarmFsPath } from "../swarm-fs.js";
import { resolveHubTemplateSelector } from "./hub-catalog.js";
import {
  MAX_CARD_PREVIEW_BATCH_TARGETS,
  defined,
  inspectBundleEntry,
  optionalBoolean,
  optionalString,
  optionalStringArray,
  readExportedBundleManifest,
  requireString,
  requireSwarmParam,
  swarmFsMutexKey,
  tryParseCid,
  type BuiltinContent,
  type DaemonCardPreview,
  type DaemonCardPreviewBatchItem,
} from "./helpers.js";

export interface DaemonStoreCatalogHost {
  readonly state: State;
  readonly mutex: InProcessKeyedMutex;
  readonly builtins: BuiltinContent;
  readonly hubManager: DaemonHubManager;
  readonly cardPreviewCache: BundleCardPreviewCache;
  readonly swarmDirectory: SwarmDirectoryAggregator;
  getStore(): Promise<IpfsStore>;
  configValue(key: ConfigKey): ConfigValue;
  isPathNotFoundError(cause: unknown): boolean;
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
  resolveLocalRef(reference: string, schemaOnly?: boolean): string;
  resolveCidForPreview(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
  formatDaemonCardPreview(
    preview: BundleCardPreview,
    scopeId?: string,
  ): DaemonCardPreview;
  readDaemonCardPreview(
    cid: string,
    signal?: AbortSignal,
    scopeId?: string,
    hubEntry?: HubSwarmEntry,
  ): Promise<DaemonCardPreview>;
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
  resolveTargetSwarm(ref: string): Promise<
    | { readonly kind: "local"; readonly url: string }
    | {
        readonly kind: "hub";
        readonly entry: HubSwarmEntry;
        readonly url: string;
      }
    | { readonly kind: "legacy"; readonly url: string }
  >;
  resolveFsReadRequest(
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
  >;
  handleSwarmFsStat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  resolvePublishSourceUri(
    source: string,
    defaultSwarm: string,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<string>;
  defaultSwarmForMcpTarget(
    target: string | undefined,
    swarm: string | undefined,
    allowTrailingSlash: boolean,
  ): string | undefined;
}

export class DaemonStoreAndCatalog {
  constructor(private readonly ctx: DaemonStoreCatalogHost) {}

  // ---- Store domain handlers ----

  async resolveCidWithBuiltins(
    cid: CID,
    options?: { signal?: AbortSignal },
    store?: IpfsStore,
  ): Promise<Uint8Array> {
    options?.signal?.throwIfAborted();
    const builtin = this.ctx.builtins.blocks.get(cid.toV1().toString());
    if (builtin) return builtin.slice();
    const activeStore = store ?? (await this.ctx.getStore());
    return activeStore.block.get(cid.toString(), options);
  }

  async resolveCardPreviewTargetCid(
    target: string,
    swarm: string | undefined,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{ readonly cid: CID; readonly hubEntry?: HubSwarmEntry }> {
    const trimmed = target.trim();
    const bareCid = tryParseCid(trimmed);
    if (bareCid) {
      return { cid: CID.parse(bareCid).toV1() };
    }
    if (/^ipfs:\/\//i.test(trimmed)) {
      const rest = trimmed.slice("ipfs://".length);
      if (!rest.includes("/")) {
        const directCid = tryParseCid(rest);
        if (!directCid) {
          throw new HostError(
            `Invalid IPFS CID in target "${target}".`,
            2,
            "INVALID_ARGUMENT",
            "validation",
          );
        }
        return { cid: CID.parse(directCid).toV1() };
      }
      const stat = (await this.ctx.handleSwarmFsStat(
        { target: trimmed },
        diagnostic,
      )) as SwarmFsStatResult;
      if (typeof stat.cid !== "string" || !stat.cid) {
        throw new HostError(
          `Target "${target}" did not resolve to a CID.`,
          1,
          "NOT_FOUND",
          "execution",
        );
      }
      return { cid: CID.parse(stat.cid).toV1() };
    }
    const defaultSwarm = this.ctx.defaultSwarmForMcpTarget(
      trimmed,
      swarm,
      true,
    );
    const statBody: Record<string, unknown> = {
      target: trimmed,
      ...(swarm !== undefined
        ? { swarm }
        : defaultSwarm !== undefined
          ? { swarm: defaultSwarm }
          : {}),
    };
    const resolved = await this.ctx.resolveFsReadRequest(statBody, {
      allowTrailingSlash: true,
      allowEmpty: true,
    });
    const hubEntry =
      resolved.mode === "swarm" && resolved.target.kind === "hub"
        ? resolved.target.entry
        : undefined;
    const stat = (await this.ctx.handleSwarmFsStat(
      statBody,
      diagnostic,
    )) as SwarmFsStatResult;
    if (typeof stat.cid !== "string" || !stat.cid) {
      throw new HostError(
        `Target "${target}" did not resolve to a CID.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    return {
      cid: CID.parse(stat.cid).toV1(),
      ...(hubEntry !== undefined ? { hubEntry } : {}),
    };
  }

  async handleBundleCardPreviews(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{ readonly items: readonly DaemonCardPreviewBatchItem[] }> {
    const rawTargets = body.targets;
    if (
      !Array.isArray(rawTargets) ||
      rawTargets.length === 0 ||
      rawTargets.length > MAX_CARD_PREVIEW_BATCH_TARGETS
    ) {
      syntax(
        `Field "targets" must be a non-empty array of at most ${String(MAX_CARD_PREVIEW_BATCH_TARGETS)} targets.`,
      );
    }
    const targets: string[] = [];
    for (const item of rawTargets) {
      if (
        typeof item !== "string" ||
        item.trim().length === 0 ||
        item.length > 2048
      ) {
        syntax(
          'Each entry in "targets" must be a non-empty string of at most 2048 characters.',
        );
      }
      targets.push(item);
    }
    const swarm = optionalString(body, "swarm");

    const resolvedEntries: Array<
      | {
          readonly ok: true;
          readonly target: string;
          readonly cid: CID;
          readonly hubEntry?: HubSwarmEntry;
        }
      | {
          readonly ok: false;
          readonly target: string;
          readonly error: { readonly code: string; readonly message: string };
        }
    > = [];
    const localCidsToRead: CID[] = [];

    for (const target of targets) {
      signal.throwIfAborted();
      try {
        const resolved = await this.resolveCardPreviewTargetCid(
          target,
          swarm,
          diagnostic,
        );
        resolvedEntries.push({
          ok: true,
          target,
          cid: resolved.cid,
          ...(resolved.hubEntry !== undefined
            ? { hubEntry: resolved.hubEntry }
            : {}),
        });
        if (resolved.hubEntry === undefined) {
          localCidsToRead.push(resolved.cid);
        }
      } catch (cause) {
        signal.throwIfAborted();
        const code =
          cause instanceof HostError || cause instanceof ContentBundleError
            ? cause.code
            : "TARGET_RESOLUTION_FAILED";
        resolvedEntries.push({
          ok: false,
          target,
          error: { code, message: message(cause) },
        });
      }
    }

    const batchResults =
      localCidsToRead.length > 0
        ? await this.ctx.cardPreviewCache.getOrReadBatch(localCidsToRead, {
            resolveCid: (key, opts) => this.ctx.resolveCidForPreview(key, opts),
            signal,
          })
        : [];

    let batchIndex = 0;
    const items: DaemonCardPreviewBatchItem[] = [];
    for (const entry of resolvedEntries) {
      if (!entry.ok) {
        items.push({
          target: entry.target,
          ok: false,
          cid: null,
          cardPreview: null,
          error: entry.error,
        });
        continue;
      }
      if (entry.hubEntry !== undefined) {
        try {
          const cardPreview = await this.ctx.readDaemonCardPreview(
            entry.cid.toString(),
            signal,
            DAEMON_API_PREVIEW_SCOPE_ID,
            entry.hubEntry,
          );
          items.push({
            target: entry.target,
            ok: true,
            cid: entry.cid.toString(),
            cardPreview,
          });
        } catch (cause) {
          signal.throwIfAborted();
          const code =
            cause instanceof HostError || cause instanceof ContentBundleError
              ? cause.code
              : "CONTENT_UNAVAILABLE";
          items.push({
            target: entry.target,
            ok: false,
            cid: entry.cid.toString(),
            cardPreview: null,
            error: { code, message: message(cause) },
          });
        }
        continue;
      }
      const result = batchResults[batchIndex++]!;
      if (result.ok) {
        items.push({
          target: entry.target,
          ok: true,
          cid: result.cid,
          cardPreview: this.ctx.formatDaemonCardPreview(result.preview),
        });
      } else {
        items.push({
          target: entry.target,
          ok: false,
          cid: result.cid,
          cardPreview: null,
          error: {
            code: result.error.code,
            message: result.error.message,
          },
        });
      }
    }

    return { items };
  }

  async handleStoreInspect(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const ref = requireString(body, "ref");
    const swarm = optionalString(body, "swarm");
    let targetRef = ref;
    if (isBuiltinReference(ref.trim())) {
      const parsed = parseBuiltinUri(ref.trim())!;
      targetRef = this.ctx.state.resolve(parsed.uri);
    }
    const trimmedTargetRef = targetRef.trim();
    if (/^ipfs:/i.test(trimmedTargetRef)) {
      const parsed = parseFsReadTarget(trimmedTargetRef, {
        allowRoot: true,
        allowTrailingSlash: false,
      });
      if (parsed.mode !== "cid" || parsed.subpath) {
        syntax(
          `Invalid IPFS URI "${ref}"; expected ipfs://<CID> without a subpath.`,
        );
      }
      targetRef = parsed.rootCid;
    }
    const named = parseNameReference(targetRef);
    if (named) {
      if (!named.swarm && !swarm) {
        syntax(
          "Explicit swarm parameter is required when inspecting a name reference without an embedded swarm.",
        );
      }
      const resolvedSwarmTarget = await this.ctx.resolveTargetSwarm(
        named.swarm ?? swarm!,
      );
      if (resolvedSwarmTarget.kind === "hub") {
        const resolved = await this.ctx.hubManager.resolvePath(
          resolvedSwarmTarget.entry.alias,
          named.name,
          { signal },
        );
        const store = await this.ctx.getStore();
        await this.ctx.hubManager.bridgeCidToStore(
          resolvedSwarmTarget.entry,
          resolved.cid,
          store,
          { signal },
        );
        return await inspectBundle(resolved.cid, {
          resolveCid: (cid, options) =>
            this.resolveCidWithBuiltins(cid, options, store),
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      }
      const swarmUrl = resolvedSwarmTarget.url;
      const ctx = await this.ctx.createSwarmContext(diagnostic);
      try {
        const resolved = await resolveReference(
          ctx,
          targetRef,
          swarmUrl,
          (localRef) => this.ctx.resolveLocalRef(localRef),
        );
        return await inspectBundle(resolved.cid, {
          resolveCid: (cid, options) =>
            this.resolveCidWithBuiltins(cid, options, ctx.store),
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      } finally {
        await this.ctx.finishSwarmContext(ctx);
      }
    }
    let scopedStore: IpfsStore | undefined;
    try {
      const inspected = await inspectBundle(targetRef, {
        resolveCid: async (cid, options) => {
          options.signal?.throwIfAborted();
          const builtin = this.ctx.builtins.blocks.get(cid.toV1().toString());
          if (builtin) return builtin.slice();
          const active = (scopedStore ??= (await this.ctx.getStore()).scope());
          return active.block.get(cid.toString(), options);
        },
        signal,
        diagnostic: (text) => {
          diagnostic(text);
        },
      });
      await scopedStore?.close();
      scopedStore = undefined;
      return inspected;
    } finally {
      if (scopedStore) {
        await scopedStore.close().catch(() => {});
      }
    }
  }

  async importBuiltCar(
    outputPath: string,
    requestOptions: {
      signal: AbortSignal;
      diagnostic: (text: string) => void;
      resolveCid: (
        cid: CID,
        options?: { signal?: AbortSignal },
      ) => Promise<Uint8Array>;
    },
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<void> {
    diagnostic("Importing build result into Store (without pinning)...");
    let importStore: IpfsStore | undefined;
    try {
      await importBundle(
        outputPath,
        async () => {
          importStore ??= (await this.ctx.getStore()).scope();
          return importStore;
        },
        requestOptions,
      );
      await importStore?.close();
      importStore = undefined;
    } catch (cause) {
      if (importStore) await importStore.close().catch(() => {});
      throw new HostError(
        `${message(cause)} CAR remains at ${JSON.stringify(outputPath)}; retry with ipab bundle import ${JSON.stringify(outputPath)}, or build with --no-import.`,
        1,
        "IMPORT_FAILED",
        "authoring",
      );
    }
  }

  async handleStoreImport(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const mode = optionalString(body, "mode") ?? "car";
    const requestOptions = {
      signal,
      diagnostic: (text: string) => {
        diagnostic(text);
      },
      resolveCid: (cid: CID, options?: { signal?: AbortSignal }) =>
        this.resolveCidWithBuiltins(cid, options),
    };
    if (mode === "assemble") {
      const path = optionalString(body, "path");
      const output = optionalString(body, "output");
      const outputDir =
        optionalString(body, "outputDir") ??
        String(this.ctx.configValue("bundle.outputDir"));
      const replace = optionalBoolean(body, "replace") ?? false;
      const autoImport = optionalBoolean(body, "autoImport") ?? false;
      diagnostic("Assembling and validating Bundle (no compilation)...");
      const result = await assembleBundle(path, {
        ...requestOptions,
        replace,
        ...defined({ output }),
        outputDir,
      });
      if (autoImport) {
        await this.importBuiltCar(result.output, requestOptions, diagnostic);
      }
      return { ...result, imported: autoImport };
    }
    const path = requireString(body, "path");
    if (mode === "build") {
      if (isBuiltinReference(path.trim())) {
        parseBuiltinUri(path.trim());
      }
      const source = path;
      const schemaOnly = optionalBoolean(body, "schemaOnly");
      const output = optionalString(body, "output");
      const outputDir =
        optionalString(body, "outputDir") ??
        String(this.ctx.configValue("bundle.outputDir"));
      const replace = optionalBoolean(body, "replace");
      const autoImport = optionalBoolean(body, "autoImport") ?? false;
      diagnostic("Validating and building bundle...");
      const result = await buildBundle(source, {
        ...requestOptions,
        ...defined({ schemaOnly, output, replace }),
        outputDir,
      });
      if (autoImport) {
        await this.importBuiltCar(result.output, requestOptions, diagnostic);
      }
      return { ...result, imported: autoImport };
    }
    if (mode === "snapshot") {
      const localInput = await resolveLocalBundleInput(path);
      if (!localInput) {
        throw new HostError(
          `Path "${path}" is not a valid local Bundle directory or CAR file.`,
          2,
          "INVALID_INPUT",
          "store",
        );
      }
      const store = await this.ctx.getStore();
      const session = `ipab-snapshot:${this.ctx.state.identity}:${randomUUID()}`;
      const owner = await Ownership.create(
        this.ctx.state,
        store,
        `snapshot:${randomUUID()}`,
        session,
      );
      try {
        const cid = await snapshotLocalBundle(localInput, owner, session, {
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
        return { cid };
      } finally {
        await owner.release();
      }
    }
    diagnostic(
      path.toLowerCase().endsWith(".car")
        ? "Validating and importing CAR into Store..."
        : "Validating and importing Bundle into Store...",
    );
    let importStore: IpfsStore | undefined;
    try {
      const imported = await importBundle(
        path,
        async () => {
          importStore ??= (await this.ctx.getStore()).scope();
          return importStore;
        },
        requestOptions,
      );
      await importStore?.close();
      importStore = undefined;
      return imported;
    } finally {
      if (importStore) {
        await importStore.close().catch(() => {});
      }
    }
  }

  async handleStoreExport(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const mode = optionalString(body, "mode") ?? "get";
    const swarm = optionalString(body, "swarm");
    const refresh = optionalBoolean(body, "refresh");

    if (mode === "render-template") {
      const selector = requireString(body, "template");
      const name = requireString(body, "name");
      const destination = optionalString(body, "destination");
      const parameters = optionalStringArray(body, "parameters") ?? [];
      const ctx = await this.ctx.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
      });
      try {
        let selectedTemplate = selector;
        let bridgeOwner: Ownership | undefined;
        const bridgeHubTemplate = async (
          hubEntry: HubSwarmEntry,
          templateCid: string,
        ) => {
          const canRetain =
            typeof ctx.store.registerOwnerAsync === "function" &&
            typeof this.ctx.state.saveHold === "function";
          if (canRetain) {
            const session = `template-render:${randomUUID()}`;
            bridgeOwner = await Ownership.create(
              this.ctx.state,
              ctx.store,
              session,
              session,
            );
            await this.ctx.hubManager.bridgeCidToStore(
              hubEntry,
              templateCid,
              ctx.store,
              { signal, stageSession: session, owner: bridgeOwner },
            );
          } else {
            await this.ctx.hubManager.bridgeCidToStore(
              hubEntry,
              templateCid,
              ctx.store,
              { signal },
            );
          }
        };
        try {
          const named = parseNameReference(selector);
          if (named) {
            const hubCandidateRef = named.swarm ?? swarm;
            const hubEntry = hubCandidateRef
              ? await this.ctx.hubManager.resolve(hubCandidateRef)
              : undefined;
            if (hubEntry) {
              const resolved = await this.ctx.hubManager.resolvePath(
                hubEntry.alias,
                named.name,
                {
                  ...(refresh !== undefined ? { refresh } : {}),
                  signal,
                },
              );
              await bridgeHubTemplate(hubEntry, resolved.cid);
              selectedTemplate = resolved.cid;
            } else {
              const swarmUrl = swarm
                ? this.ctx.state.resolveSwarm(swarm)
                : undefined;
              selectedTemplate = (
                await resolveReference(
                  ctx,
                  selector,
                  swarmUrl,
                  (localRef) => this.ctx.state.resolve(localRef),
                  false,
                  "local-first",
                )
              ).cid;
            }
          } else {
            let explicit = false;
            try {
              CID.parse(selector);
              explicit = true;
            } catch {
              /* Not a CID. */
            }
            explicit ||= selector.toLowerCase().endsWith(".car");
            if (!explicit) {
              try {
                await lstat(selector);
                explicit = true;
              } catch (cause) {
                if (
                  !nodeError(cause, "ENOENT") &&
                  !nodeError(cause, "ENOTDIR")
                ) {
                  throw cause;
                }
              }
            }
            if (!explicit) {
              templateName(selector);
              if (!swarm) {
                throw new HostError(
                  "Template selectors require a selected Swarm. Use --swarm or swarm use, or supply an explicit Bundle directory, CAR, exact CID or IPAB URI.",
                );
              }
              const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
              if (resolvedSwarm.kind === "hub") {
                const templateCid =
                  await this.ctx.hubManager.withVerifiedCatalogSession(
                    resolvedSwarm.entry.alias,
                    {
                      ...(refresh !== undefined ? { refresh } : {}),
                      signal,
                    },
                    (session) =>
                      resolveHubTemplateSelector(session, selector, signal),
                  );
                await bridgeHubTemplate(resolvedSwarm.entry, templateCid);
                selectedTemplate = templateCid;
              } else {
                selectedTemplate = await resolveTemplateSelector(
                  ctx,
                  selector,
                  resolvedSwarm.url,
                );
              }
            }
          }
          return await initApp(name, destination, {
            signal,
            diagnostic: (text) => {
              diagnostic(text);
            },
            resolveCid: (cid, options) =>
              this.resolveCidWithBuiltins(cid, options, ctx.store),
            template: selectedTemplate,
            parameters,
          });
        } finally {
          await bridgeOwner?.release().catch(() => {});
        }
      } finally {
        await this.ctx.finishSwarmContext(ctx);
      }
    }

    const target = optionalString(body, "target") ?? requireString(body, "ref");
    const destination = optionalString(body, "destination");
    const raw = optionalBoolean(body, "raw") ?? false;
    if (!isBuiltinReference(target)) {
      const bareCid = tryParseCid(target);
      const parsedFs = bareCid
        ? undefined
        : parseFsReadTarget(target, {
            allowRoot: true,
            allowTrailingSlash: true,
            allowEmpty: false,
          });
      if (parsedFs?.mode === "swarm" && !parsedFs.swarm && !swarm) {
        syntax(
          "Explicit swarm parameter is required when exporting a Swarm path without an embedded swarm.",
        );
      }
      const candidateHubRef =
        parsedFs?.mode === "swarm" ? (parsedFs.swarm ?? swarm) : swarm;
      if (candidateHubRef) {
        const hubEntry = await this.ctx.hubManager.resolve(candidateHubRef);
        if (hubEntry) {
          const hubTarget: { path?: string; cid?: string } = bareCid
            ? { cid: bareCid }
            : parsedFs?.mode === "cid"
              ? {
                  cid: parsedFs.rootCid,
                  ...(parsedFs.subpath ? { path: parsedFs.subpath } : {}),
                }
              : { path: parsedFs?.path ?? target };
          const exported = await this.ctx.hubManager.get(hubEntry.alias, {
            ...hubTarget,
            ...(destination !== undefined ? { destination } : {}),
            raw,
            ...(refresh !== undefined ? { refresh } : {}),
            signal,
          });
          const bundleMeta =
            exported.kind === "bundle"
              ? await readExportedBundleManifest(exported.destination)
              : null;
          return {
            target,
            ...exported,
            ...(bundleMeta
              ? { entryFile: bundleMeta.entryFile, title: bundleMeta.title }
              : {}),
          };
        }
      }
    }
    const ctx = await this.ctx.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      let targetCid: string;
      let resolvedSwarm = swarm ?? "local";
      let sourcePath: string | undefined;

      if (isBuiltinReference(target)) {
        const parsed = parseBuiltinUri(target)!;
        targetCid = schemaAlias(parsed.uri);
        sourcePath = parsed.name;
        resolvedSwarm = "builtin";
      } else {
        let bareCid: string | undefined;
        try {
          bareCid = CID.parse(target).toV1().toString();
        } catch {
          bareCid = undefined;
        }
        if (bareCid) {
          targetCid = bareCid;
        } else {
          const fsReq = await this.ctx.resolveFsReadRequest(
            { target, ...(swarm !== undefined ? { swarm } : {}) },
            { allowTrailingSlash: true, allowEmpty: false },
          );
          if (fsReq.mode === "cid") {
            const st = await statDirectCidPath(
              ctx,
              fsReq.rootCid,
              fsReq.subpath,
              fsReq.swarmHint ? { swarmHint: fsReq.swarmHint } : undefined,
            );
            if (!st.cid) {
              throw new HostError(
                `Target "${target}" could not be resolved to a CID.`,
                1,
                "NOT_FOUND",
                "store",
              );
            }
            targetCid = st.cid;
            sourcePath = fsReq.subpath || undefined;
            resolvedSwarm = fsReq.swarmHint ?? "ipfs";
          } else {
            const st = await statSwarmFsPath(ctx, fsReq.url, fsReq.path, {
              forceRefresh: refresh ?? false,
            });
            if (!st.cid) {
              throw new HostError(
                `Target "${target}" could not be resolved to a CID.`,
                1,
                "NOT_FOUND",
                "store",
              );
            }
            targetCid = st.cid;
            sourcePath = fsReq.path || undefined;
            resolvedSwarm = fsReq.url;
          }
        }
      }

      const source = IpfsStore.fromClient(
        {
          block: {
            get: (key, options) => {
              options?.signal?.throwIfAborted();
              const builtinBlock = this.ctx.builtins.blocks.get(
                CID.parse(key).toV1().toString(),
              );
              return builtinBlock
                ? Promise.resolve(builtinBlock.slice())
                : ctx.store.block.get(key, options);
            },
          },
        },
        ctx.store.limits,
      );
      try {
        const exported = await exportFsTarget(source, targetCid, {
          ...(destination !== undefined ? { output: destination } : {}),
          raw,
          ...(sourcePath !== undefined ? { sourcePath } : {}),
          signal,
        });
        const bundleMeta =
          exported.kind === "bundle"
            ? await inspectBundleEntry(source, exported.cid, {
                signal,
              })
            : null;
        return {
          target,
          swarm: resolvedSwarm,
          ...exported,
          ...(bundleMeta?.kind === "bundle"
            ? { entryFile: bundleMeta.entryFile, title: bundleMeta.title }
            : {}),
          directory: exported.destination,
        };
      } finally {
        await source.close();
      }
    } finally {
      await this.ctx.finishSwarmContext(ctx);
    }
  }

  invalidateSwarmDirectory(swarmUrl: string): void {
    this.ctx.swarmDirectory.invalidateSwarm(swarmUrl);
  }

  async withDirectorySource<T>(
    resolvedSwarm:
      | {
          readonly kind: "hub";
          readonly entry: HubSwarmEntry;
          readonly url: string;
        }
      | { readonly kind: "local" | "legacy"; readonly url: string },
    diagnostic: (text: string, progress?: boolean) => void,
    fn: (source: ReturnType<typeof createLocalDirectorySource>) => Promise<T>,
  ): Promise<T> {
    if (resolvedSwarm.kind === "hub") {
      const source = createHubDirectorySource(
        this.ctx.hubManager,
        resolvedSwarm.entry.alias,
        resolvedSwarm.entry.url,
        resolvedSwarm.entry.alias,
      );
      return fn(source);
    }
    const found = this.ctx.state
      .allSwarms()
      .find((entry) => entry.cid === resolvedSwarm.url);
    const alias = found?.alias ?? null;
    return this.ctx.withSwarmContext(
      (ctx) => fn(createLocalDirectorySource(ctx, resolvedSwarm.url, alias)),
      diagnostic,
      { includeSecrets: false },
    );
  }

  async resolveBundleSchemaCid(
    targetRef: string,
    resolvedSwarm:
      | {
          readonly kind: "hub";
          readonly entry: HubSwarmEntry;
          readonly url: string;
        }
      | { readonly kind: "local" | "legacy"; readonly url: string },
    diagnostic: (text: string, progress?: boolean) => void,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const localInput =
      !isBuiltinReference(targetRef) &&
      !parseNameReference(targetRef) &&
      !tryParseCid(targetRef)
        ? await resolveLocalBundleInput(targetRef)
        : undefined;
    const ctx = await this.ctx.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
      includeSecrets: false,
    });
    let owner: Ownership | undefined;
    try {
      let bundleCid: string;
      if (localInput) {
        const session = `resolve-schema:${randomUUID()}`;
        owner = await Ownership.create(
          this.ctx.state,
          ctx.store,
          `resolve-schema:${randomUUID()}`,
          session,
        );
        bundleCid = await snapshotLocalBundle(localInput, owner, session, {
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      } else if (isBuiltinReference(targetRef)) {
        bundleCid = this.ctx.state.resolve(targetRef);
      } else if (resolvedSwarm.kind === "hub") {
        const bareCid = tryParseCid(targetRef);
        if (bareCid) {
          await this.ctx.hubManager.bridgeCidToStore(
            resolvedSwarm.entry,
            bareCid,
            ctx.store,
            { ...(signal ? { signal } : {}) },
          );
          bundleCid = bareCid;
        } else {
          const named = parseNameReference(targetRef);
          const pathStr = named ? named.name : targetRef;
          const resolved = await this.ctx.hubManager.resolvePath(
            resolvedSwarm.entry.alias,
            pathStr,
            { refresh, ...(signal ? { signal } : {}) },
          );
          await this.ctx.hubManager.bridgeCidToStore(
            resolvedSwarm.entry,
            resolved.cid,
            ctx.store,
            { ...(signal ? { signal } : {}) },
          );
          bundleCid = resolved.cid;
        }
      } else {
        const resolved = await resolveReference(
          ctx,
          targetRef,
          resolvedSwarm.url,
          (localRef) => this.ctx.state.resolve(localRef),
          false,
          refresh ? "active" : "local-first",
        );
        bundleCid = resolved.cid;
      }
      const bundle = await openBundle(CID.parse(bundleCid), {
        resolveCid: (key, options) =>
          this.resolveCidWithBuiltins(key, options, ctx.store),
        shallow: true,
      });
      return bundle.schemaKey;
    } finally {
      await owner?.release();
      await this.ctx.finishSwarmContext(ctx);
    }
  }

  async handleSwarmAppsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AppsDirectoryListResult> {
    const swarm = requireSwarmParam(body);
    const query = optionalString(body, "query");
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
    return this.withDirectorySource(resolvedSwarm, diagnostic, (source) =>
      this.ctx.swarmDirectory.listApps(source, {
        ...(query !== undefined ? { query } : {}),
        refresh,
        ...(signal ? { signal } : {}),
      }),
    );
  }

  async handleSwarmAppsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AppInspectResult> {
    const swarm = requireSwarmParam(body);
    const appRaw = requireString(body, "app");
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
    const classified = classifyAppReference(appRaw);

    if (classified.kind === "builtin") {
      rejectBuiltinAppReference(classified.raw);
    }
    if (classified.kind === "invalid") {
      throw invalidAppReferenceError(classified.raw);
    }

    let owner: Ownership | undefined;
    const inspectLocalPath = async (
      localPath: string,
    ): Promise<AppInspectResult> => {
      const localApp = await resolveLocalBundleInput(localPath);
      if (!localApp) {
        throw new HostError(
          `Local App bundle input "${localPath}" is invalid.`,
          2,
          "VALIDATION_ERROR",
          "validation",
        );
      }
      const store = await this.ctx.getStore();
      const session = `app-inspect:${randomUUID()}`;
      owner = await Ownership.create(
        this.ctx.state,
        store,
        `app-inspect:${randomUUID()}`,
        session,
      );
      const localCid = await snapshotLocalBundle(localApp, owner, session, {
        ...(signal ? { signal } : {}),
        diagnostic: (text) => {
          diagnostic(text);
        },
      });
      try {
        return await this.withDirectorySource(
          resolvedSwarm,
          diagnostic,
          (source) =>
            this.ctx.swarmDirectory.inspectApp(source, localCid, {
              refresh,
              ...(signal ? { signal } : {}),
            }),
        );
      } catch (cause) {
        if (cause instanceof HostError && cause.code === "NOT_FOUND") {
          const baseBindings = await this.withDirectorySource(
            resolvedSwarm,
            diagnostic,
            (source) =>
              this.ctx.swarmDirectory.listBindings(source, {
                refresh,
                ...(signal ? { signal } : {}),
              }),
          );
          const syntheticSource: ReturnType<typeof createLocalDirectorySource> =
            {
              swarmUrl: `local-inspect:${localCid}`,
              readHead: () =>
                Promise.resolve({
                  swarm: baseBindings.swarm,
                  alias: baseBindings.alias,
                  snapshotKey: localCid,
                }),
              readSnapshot: () =>
                Promise.resolve({
                  swarm: baseBindings.swarm,
                  alias: baseBindings.alias,
                  snapshotKey: localCid,
                  paths: {
                    appPath: baseBindings.appPath,
                    bindingPath: baseBindings.bindingPath,
                    skillPath: "ipab/skills",
                    templatePath: "ipab/templates",
                  },
                  appEntries: [{ name: "local", cid: localCid }],
                  bindings: baseBindings.items
                    .filter((item) => item.appCid !== null)
                    .map((item) => ({
                      schemaCid: item.schemaCid,
                      appCid: item.appCid!,
                    })),
                  typeSkills: baseBindings.items
                    .filter((item) => item.skill !== null)
                    .map((item) => ({
                      schemaCid: item.schemaCid,
                      cid: item.skill!.cid,
                      path: item.skill!.path,
                    })),
                  readBlock: (cid, blockSignal) =>
                    this.resolveCidWithBuiltins(
                      CID.parse(cid),
                      blockSignal ? { signal: blockSignal } : {},
                      store,
                    ),
                }),
            };
          const inspected = await this.ctx.swarmDirectory.inspectApp(
            syntheticSource,
            localCid,
            { ...(signal ? { signal } : {}) },
          );
          this.ctx.swarmDirectory.invalidateSwarm(syntheticSource.swarmUrl);
          return {
            swarm: baseBindings.swarm,
            alias: baseBindings.alias,
            app: {
              ...inspected.app,
              appName: null,
              appNames: [],
              path: null,
              name: inspected.app.title ?? localCid,
            },
          };
        }
        throw cause;
      }
    };

    try {
      if (classified.kind === "explicit-local-path") {
        return await inspectLocalPath(classified.raw);
      }

      if (classified.kind === "bare-app-name") {
        try {
          return await this.withDirectorySource(
            resolvedSwarm,
            diagnostic,
            (source) =>
              this.ctx.swarmDirectory.inspectApp(source, classified.name, {
                refresh,
                ...(signal ? { signal } : {}),
              }),
          );
        } catch (cause) {
          if (this.ctx.isPathNotFoundError(cause)) {
            throw this.ctx.bareAppNotFoundError(classified.name, [
              this.ctx.formatSwarmDisplayLabel(resolvedSwarm),
            ]);
          }
          throw cause;
        }
      }

      let lookupRef: string;
      if (classified.kind === "ipab-uri") {
        const controller = new AbortController();
        lookupRef = await this.ctx.resolvePublishSourceUri(
          classified.raw,
          swarm,
          diagnostic,
          signal ?? controller.signal,
        );
      } else {
        lookupRef = classified.cid;
      }

      return await this.withDirectorySource(
        resolvedSwarm,
        diagnostic,
        (source) =>
          this.ctx.swarmDirectory.inspectApp(source, lookupRef, {
            refresh,
            ...(signal ? { signal } : {}),
          }),
      );
    } finally {
      await owner?.release();
    }
  }

  async handleSwarmAppsSet(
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
  }> {
    const swarm = requireSwarmParam(body);
    const name = requireString(body, "name");
    const replace = optionalBoolean(body, "replace") ?? false;
    const expect = optionalString(body, "expect");
    const cidParam = optionalString(body, "cid");
    const sourceParam = optionalString(body, "source");
    const appRefParam = optionalString(body, "appRef");

    const refCount =
      (cidParam !== undefined ? 1 : 0) +
      (sourceParam !== undefined ? 1 : 0) +
      (appRefParam !== undefined ? 1 : 0);
    if (refCount !== 1) {
      syntax('App set requires exactly one of "cid", "source", or "appRef".');
    }
    if (replace && expect !== undefined) {
      throw new HostError(
        "Cannot specify both --replace and --expect.",
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }

    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
    const rawRef = cidParam ?? sourceParam ?? appRefParam!;

    const sourceStore = await this.ctx.getStore();
    let owner: Ownership | undefined;
    try {
      let targetCid: string;
      if (cidParam !== undefined) {
        targetCid = exactCid(cidParam);
      } else {
        const classified = classifyAppReference(rawRef);
        switch (classified.kind) {
          case "builtin":
            return rejectBuiltinAppReference(classified.raw);
          case "cid":
          case "ipfs-cid":
            targetCid = classified.cid;
            break;
          case "ipab-uri": {
            const controller = new AbortController();
            targetCid = await this.ctx.resolvePublishSourceUri(
              classified.raw,
              swarm,
              diagnostic,
              signal ?? controller.signal,
            );
            break;
          }
          case "explicit-local-path": {
            const localApp = await resolveLocalBundleInput(classified.raw);
            if (!localApp) {
              throw new HostError(
                `Local App bundle input "${classified.raw}" is invalid.`,
                2,
                "VALIDATION_ERROR",
                "validation",
              );
            }
            const session = `app-set:${randomUUID()}`;
            owner = await Ownership.create(
              this.ctx.state,
              sourceStore,
              `app-set:${randomUUID()}`,
              session,
            );
            targetCid = await snapshotLocalBundle(localApp, owner, session, {
              ...(signal ? { signal } : {}),
              diagnostic: (text) => {
                diagnostic(text);
              },
            });
            break;
          }
          case "bare-app-name":
          case "invalid":
            throw new HostError(
              `Invalid app set source "${rawRef}": expected an App Bundle CID, ipab:// URI, ipfs://<CID>, or explicit local path (e.g. ./app or ./app.car).`,
              2,
              "VALIDATION_ERROR",
              "validation",
            );
        }
      }

      let result: {
        readonly swarm: string;
        readonly name: string;
        readonly path: string;
        readonly cid: string;
        readonly updated: boolean;
      };
      if (resolvedSwarm.kind === "hub") {
        result = await this.ctx.hubManager.setApp(resolvedSwarm.entry.alias, {
          name,
          cid: targetCid,
          replace,
          ...(expect !== undefined ? { expect } : {}),
          sourceStore,
          ...(signal ? { signal } : {}),
        });
      } else {
        const url = resolvedSwarm.url;
        result = await this.ctx.mutex.run(swarmFsMutexKey(url), () =>
          this.ctx.withSwarmContext(
            (ctx) =>
              setSwarmApp(ctx, url, {
                name,
                cid: targetCid,
                replace,
                ...(expect !== undefined ? { expect } : {}),
              }),
            diagnostic,
          ),
        );
      }

      this.invalidateSwarmDirectory(resolvedSwarm.url);

      let compactApp: AppCompactSummary;
      try {
        const inspected = await this.withDirectorySource(
          resolvedSwarm,
          diagnostic,
          (source) =>
            this.ctx.swarmDirectory.inspectApp(source, result.cid, {
              ...(signal ? { signal } : {}),
            }),
        );
        compactApp = {
          cid: inspected.app.cid,
          name: inspected.app.name,
          appName: inspected.app.appName,
          appNames: inspected.app.appNames,
          title: inspected.app.title,
          description: inspected.app.description,
          version: inspected.app.version,
          source: inspected.app.source,
          discovery: inspected.app.discovery,
          discoveryStatus: inspected.app.discoveryStatus,
          metadataAvailable: inspected.app.metadataAvailable,
          degradedReason: inspected.app.degradedReason ?? null,
        };
      } catch {
        compactApp = {
          cid: result.cid,
          name: result.name,
          appName: result.name,
          appNames: [result.name],
          title: null,
          description: null,
          version: null,
          source: "apps",
          discovery: null,
          discoveryStatus: "missing",
          metadataAvailable: false,
          degradedReason: "BLOCKS_UNAVAILABLE",
        };
      }

      return {
        swarm: result.swarm,
        name: result.name,
        path: result.path,
        cid: result.cid,
        updated: result.updated,
        app: compactApp,
      };
    } finally {
      await owner?.release();
    }
  }

  async handleSwarmAppsRm(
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
  }> {
    const swarm = requireSwarmParam(body);
    const name = requireString(body, "name");
    const expect = optionalString(body, "expect");
    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);

    let result: {
      readonly swarm: string;
      readonly name: string;
      readonly path: string;
      readonly removedCid: string;
      readonly referencedByBindings: string[];
      readonly warning: string | null;
    };
    if (resolvedSwarm.kind === "hub") {
      result = await this.ctx.hubManager.removeApp(resolvedSwarm.entry.alias, {
        name,
        ...(expect !== undefined ? { expect } : {}),
        ...(signal ? { signal } : {}),
      });
    } else {
      const url = resolvedSwarm.url;
      result = await this.ctx.mutex.run(swarmFsMutexKey(url), () =>
        this.ctx.withSwarmContext(
          (ctx) =>
            removeSwarmApp(ctx, url, {
              name,
              ...(expect !== undefined ? { expect } : {}),
            }),
          diagnostic,
        ),
      );
    }

    this.invalidateSwarmDirectory(resolvedSwarm.url);

    return {
      swarm: result.swarm,
      name: result.name,
      path: result.path,
      removedCid: result.removedCid,
      referencedByBindings: result.referencedByBindings,
      warning: result.warning,
    };
  }

  async handleSwarmBindingsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<BindingsDirectoryListResult> {
    const swarm = requireSwarmParam(body);
    const query = optionalString(body, "query");
    const onlyBound = optionalBoolean(body, "onlyBound") ?? false;
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
    return this.withDirectorySource(resolvedSwarm, diagnostic, (source) =>
      this.ctx.swarmDirectory.listBindings(source, {
        ...(query !== undefined ? { query } : {}),
        onlyBound,
        refresh,
        ...(signal ? { signal } : {}),
      }),
    );
  }

  async handleSwarmBindingsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<BindingInspectResult> {
    const swarm = requireSwarmParam(body);
    const schemaCidParam = optionalString(body, "schemaCid");
    const targetParam = optionalString(body, "target");
    const targetOrSchemaParam = optionalString(body, "targetOrSchema");
    const refresh = optionalBoolean(body, "refresh") ?? false;

    if (schemaCidParam !== undefined && targetParam !== undefined) {
      throw new HostError(
        'Parameters "schemaCid" and "target" are mutually exclusive.',
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }
    if (
      schemaCidParam === undefined &&
      targetParam === undefined &&
      targetOrSchemaParam === undefined
    ) {
      throw new HostError(
        'Either "schemaCid" or "target" is required.',
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }

    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
    let resolvedSchemaCid: string;
    let resolvedTarget: string | null = null;

    const resolveTargetSchema = async (rawTarget: string): Promise<string> => {
      try {
        return await this.resolveBundleSchemaCid(
          rawTarget,
          resolvedSwarm,
          diagnostic,
          refresh,
          signal,
        );
      } catch (cause) {
        if (
          cause instanceof HostError &&
          (cause.message.startsWith("Local bundle input does not exist:") ||
            cause.message.startsWith("Local bundle input must be"))
        ) {
          throw new HostError(
            `Invalid binding inspect target "${rawTarget}": ${cause.message.replace(/\s*Pass a Bundle directory[\s\S]*$/, "")} Pass a Schema CID, builtin://schema/<name>, a Bundle CID, an ipab:// URI, or an existing local Bundle directory / .car file.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        throw cause;
      }
    };

    if (schemaCidParam !== undefined) {
      resolvedSchemaCid = this.ctx.state.resolve(
        schemaAlias(schemaCidParam),
        true,
      );
    } else if (targetParam !== undefined) {
      resolvedTarget = targetParam;
      resolvedSchemaCid = await resolveTargetSchema(targetParam);
    } else {
      let maybeSchema: string | undefined;
      try {
        maybeSchema = this.ctx.state.resolve(
          schemaAlias(targetOrSchemaParam!),
          true,
        );
      } catch {
        maybeSchema = undefined;
      }
      if (maybeSchema) {
        resolvedSchemaCid = maybeSchema;
      } else {
        resolvedTarget = targetOrSchemaParam!;
        resolvedSchemaCid = await resolveTargetSchema(targetOrSchemaParam!);
      }
    }

    const inspected = await this.withDirectorySource(
      resolvedSwarm,
      diagnostic,
      (source) =>
        this.ctx.swarmDirectory.inspectBinding(source, resolvedSchemaCid, {
          target: resolvedTarget,
          refresh,
          ...(signal ? { signal } : {}),
        }),
    );

    let bundleType = inspected.bundleType;
    let contentType = inspected.contentType;
    let schemaTitle = inspected.schemaTitle;
    let schemaDescription = inspected.schemaDescription;
    let metadataAvailable = inspected.metadataAvailable;
    let degradedReason = inspected.degradedReason ?? null;

    if (!bundleType) {
      try {
        const store = await this.ctx.getStore();
        const parsedSchema = CID.parse(resolvedSchemaCid).toV1();
        const blockBytes = await this.resolveCidWithBuiltins(
          parsedSchema,
          signal ? { signal } : {},
          store,
        );
        bundleType = (await decodeSchema(parsedSchema, blockBytes)).type;
        contentType =
          typeof bundleType.contentType === "string"
            ? bundleType.contentType
            : contentType;
        const schemaObj =
          bundleType.schema &&
          typeof bundleType.schema === "object" &&
          !Array.isArray(bundleType.schema)
            ? (bundleType.schema as Record<string, unknown>)
            : null;
        if (
          schemaObj &&
          typeof schemaObj.title === "string" &&
          schemaObj.title.trim()
        ) {
          schemaTitle = schemaObj.title;
        }
        if (
          schemaObj &&
          typeof schemaObj.description === "string" &&
          schemaObj.description.trim()
        ) {
          schemaDescription = schemaObj.description;
        }
        metadataAvailable = true;
        degradedReason = null;
      } catch {
        // Keep degraded metadata as reported by aggregator.
      }
    }

    return {
      ...inspected,
      bundleType,
      contentType,
      schemaTitle,
      schemaDescription,
      metadataAvailable,
      degradedReason,
    };
  }

  async handleBindingResolve(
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
  }> {
    const targetOrSchema = requireString(body, "targetOrSchema");
    const swarm = requireSwarmParam(body);
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
    const url = resolvedSwarm.url;

    let schemaCid: string | undefined;
    let target: string | null = null;

    try {
      schemaCid = this.ctx.state.resolve(schemaAlias(targetOrSchema), true);
    } catch {
      schemaCid = undefined;
    }

    if (!schemaCid) {
      target = targetOrSchema;
      schemaCid = await this.resolveBundleSchemaCid(
        targetOrSchema,
        resolvedSwarm,
        diagnostic,
        refresh,
        signal,
      );
    }

    let appCid: string | undefined;
    let source: string | undefined;

    if (resolvedSwarm.kind === "hub") {
      const association = await this.ctx.hubManager.resolveBinding(
        resolvedSwarm.entry.alias,
        schemaCid,
        { refresh, ...(signal ? { signal } : {}) },
      );
      if (association) {
        appCid = association.appCid;
        source = resolvedSwarm.entry.url;
      }
    } else {
      const ctx = await this.ctx.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
        includeSecrets: false,
      });
      try {
        const association = await swarmAssociation(
          ctx,
          url,
          schemaCid,
          refresh ? "active" : "local-first",
        );
        if (association) {
          appCid = association.appCid;
          source = isLocalSwarm(url) ? LOCAL_SWARM_ALIAS : url;
        }
      } finally {
        await this.ctx.finishSwarmContext(ctx);
      }
    }

    if (!appCid || !source) {
      const displaySwarm = isLocalSwarm(url) ? LOCAL_SWARM_ALIAS : url;
      throw new HostError(
        `No App registered for Schema ${schemaCid} in Swarm ${displaySwarm}.`,
        1,
        "NOT_FOUND",
        "validation",
      );
    }

    let inspected: BindingInspectResult | null = null;
    try {
      inspected = await this.handleSwarmBindingsInspect(
        {
          swarm,
          schemaCid,
          refresh: false,
        },
        diagnostic,
        signal,
      );
    } catch {
      // Keep inspected as null when metadata enrichment is unavailable.
    }

    const defaultApp = inspected?.defaultApp ?? null;
    const schemaSummary: SchemaSummary = {
      schemaCid,
      contentType: inspected?.contentType ?? null,
      title: inspected?.schemaTitle ?? null,
      description: inspected?.schemaDescription ?? null,
      metadataAvailable: inspected?.metadataAvailable ?? false,
    };
    const skill: TypeSkillSummary | null = inspected?.skill
      ? {
          cid: inspected.skill.cid,
          name: inspected.skill.name,
          description: inspected.skill.description,
          path: inspected.skill.path,
          metadataAvailable: inspected.skill.metadataAvailable,
        }
      : null;

    return {
      target,
      schemaCid,
      appCid,
      appName: defaultApp?.name ?? appCid,
      appTitle: defaultApp?.title ?? null,
      appDescription: defaultApp?.description ?? null,
      source,
      schema: schemaSummary,
      defaultApp,
      candidateApps: inspected?.candidateApps ?? [],
      skill,
      metadataAvailable: inspected?.metadataAvailable ?? false,
    };
  }
}
