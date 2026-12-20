import { randomUUID } from "node:crypto";
import { mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { ContentBundleError, openBundle } from "@ipab/bundle";
import {
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IpabAbiError,
  type JsonRpcMessage,
} from "@ipab/app-protocol";
import {
  isValidChannelName,
  validateChannelPayload,
} from "@ipab/app-protocol/protocol";
import { ContentError, type IpfsStore } from "@ipab/ipfs-store";
import { readAppSessionDeclaration } from "../app-session.js";
import {
  resolveLocalBundleInput,
  snapshotLocalBundle,
  type LocalBundleInput,
} from "../authoring.js";
import {
  isLocalSwarm,
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  type ConfigKey,
  type ConfigValue,
} from "../config.js";
import type {
  OpenPendingDraftDescriptor,
  OpenTargetDescriptor,
  SaveOpenDraftResult,
  SaveOpenTargetResult,
} from "../context.js";
import type { PreparedRun } from "../daemon-client.js";
import {
  EmbedSessionError,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  type EmbedDetachRequest,
  type EmbedEventsRequest,
  type EmbedRpcRequest,
  type EmbedSessionOpenRequest,
  type EmbedSessionTargetSpec,
} from "../daemon-embed-session.js";
import { copyReachableBlocks, type DaemonHubManager } from "../daemon-hub.js";
import type { PreviewThumbnailRegistry } from "../daemon-preview-assets.js";
import { decodeIpcValue, encodeIpcValue } from "../daemon-protocol.js";
import {
  IPAB_MCP_CHANNEL_NAME,
  isExternalInterruption,
  type OpenSessionMetadataReportInput,
  type PreparedOpenTarget,
  type ReadAssetBundleFileResult,
  type ResolvedAppAssetsBundle,
  type ResolvedOpenTarget,
  type SessionRegistry,
  type SessionRunHost,
} from "../daemon-session-registry.js";
import {
  DEFAULT_APP_ASSET_ROOT,
  DEFAULT_MAX_STATIC_ASSET_BYTES,
  normalizeAssetRootPath,
  normalizeRelativeAssetPath,
} from "../daemon-static-assets.js";
import { IPAB_STATIC_CHANNEL_NAME } from "../daemon-static-content-constants.js";
import { HostError, message, syntax } from "../errors.js";
import {
  filters,
  listHistory,
  Ownership,
  recoverInactive,
  removeHistory,
  runOutputPath,
  saveHistory,
  selectedIds,
} from "../history.js";
import type { HubSwarmEntry } from "../hub-store.js";
import { ContextHandler, ContextServer } from "../ipc.js";
import { formatNameReference, parseNameReference } from "../name-reference.js";
import {
  classifyOpenDocumentTarget,
  formatSwarmOpenUri,
} from "../open-document-target.js";
import {
  OutputSpace,
  validatedBundle,
  type ValidatedAppCache,
} from "../space.js";
import { beginShutdownSpan, endShutdownSpan } from "../shutdown-trace.js";
import {
  exactCid,
  type Association,
  type RunRecord,
  type State,
} from "../state.js";
import {
  resolveReference,
  swarmAssociation,
  type InProcessKeyedMutex,
  type SwarmContext,
} from "../swarm.js";
import {
  commitSwarmPaths,
  setSwarmFsPath,
  statSwarmFsPath,
} from "../swarm-fs.js";
import { normalizeSwarmFsPath, parseFsReadTarget } from "../swarm-fs-core.js";
import {
  createConsoleGrant,
  type SystemConsoleHost,
} from "../system-console.js";
import type { UnixfsMutation } from "../unixfs-tree.js";
import {
  LOCAL_SWARM_MUTEX_KEY,
  canonicalLocalPath,
  createBridgedRunChannel,
  errorToPayload,
  isCasConflictError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString,
  resolveOpenDraftTarget,
  storeFactoryFor,
  tryParseCid,
  type ActiveRunSession,
  type BuiltinContent,
  type OpenDraftTarget,
} from "./helpers.js";

export interface DaemonRunsHost {
  readonly generation: string;
  readonly state: State;
  readonly mutex: InProcessKeyedMutex;
  readonly builtins: BuiltinContent;
  readonly hubManager: DaemonHubManager;
  readonly sessionRegistry: SessionRegistry;
  readonly previewThumbnailRegistry: PreviewThumbnailRegistry;
  readonly validatedAppCache: ValidatedAppCache;
  readonly systemConsole: SystemConsoleHost;
  readonly activeRuns: Map<string, ActiveRunSession>;
  readonly runDraftTargets: Map<string, OpenDraftTarget>;
  readonly closing: boolean;
  readonly diagnostic: ((text: string) => void) | undefined;
  getStore(): Promise<IpfsStore>;
  configValue(key: ConfigKey): ConfigValue;
  configuredConsoleCid(): string | null;
  resolveAppReference(params: {
    readonly app: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly allowLocalSwarmFallback: boolean;
    readonly appLocalFallbackPath?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string, progress?: boolean) => void;
    readonly context?: SwarmContext;
    readonly store?: IpfsStore;
    readonly owner?: Ownership;
    readonly snapshotSession?: string;
    readonly bridgeToStore?: boolean;
    readonly readMode?: "active" | "local-first";
  }): Promise<{
    readonly cid: string | null;
    readonly localFallbackPath?: string;
    readonly localInputUsed: boolean;
  }>;
  resolveExecAppReference(
    params: {
      readonly app: string;
      readonly appLocalFallbackPath?: string;
      readonly swarm?: string;
      readonly swarmExplicit?: boolean;
      readonly refresh?: boolean;
      readonly raw?: boolean;
      readonly signal?: AbortSignal;
    },
    context?: SwarmContext,
    store?: IpfsStore,
  ): Promise<string>;
  createSwarmContext(
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean | undefined; includeSecrets?: boolean },
  ): Promise<SwarmContext>;
  finishSwarmContext(ctx: SwarmContext): Promise<void>;
  acquireDeleteTombstone(canonicalId: string): Promise<void>;
  releaseDeleteTombstone(canonicalId: string): Promise<void>;
  resolveTargetSwarm(ref: string): Promise<
    | { readonly kind: "local"; readonly url: string }
    | {
        readonly kind: "hub";
        readonly entry: HubSwarmEntry;
        readonly url: string;
      }
    | { readonly kind: "legacy"; readonly url: string }
  >;
  handleSwarmFsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<unknown>;
  handleSwarmFsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
}

export class DaemonRunsCoordinator {
  constructor(private readonly ctx: DaemonRunsHost) {}

  // ---- Runs domain handlers ----

  async resolveScopedTarget(
    runId: string,
    spec: EmbedSessionTargetSpec,
    signal: AbortSignal,
  ): Promise<ResolvedOpenTarget> {
    const denied = new EmbedSessionError(
      "EMBED_FORBIDDEN",
      "Target or App is outside the permitted scope.",
    );
    signal.throwIfAborted();
    const run = this.ctx.activeRuns.get(runId);
    if (
      !run ||
      run.finished ||
      !run.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY) ||
      !run.handler.resolveBundleReference
    )
      throw denied;
    const store = run.handler.store;
    try {
      const selected = await this.ctx.resolveTargetSwarm(
        run.selectedSwarm ?? LOCAL_SWARM_ALIAS,
      );
      const named = spec.target.startsWith("ipab://")
        ? parseNameReference(spec.target)
        : null;
      if (named) {
        if (!named.swarm && !spec.swarm) throw denied;
      } else if (CID.parse(spec.target).toV1().toString() !== spec.target)
        throw denied;
      for (const ref of [spec.swarm, named?.swarm]) {
        if (
          ref &&
          (await this.ctx.resolveTargetSwarm(ref)).url !== selected.url
        )
          throw denied;
      }
      const path = named
        ? normalizeSwarmFsPath(named.name, { allowRoot: true }).path
        : null;
      const uri =
        path === null
          ? null
          : formatNameReference(
              selected.kind === "hub"
                ? selected.entry.alias
                : selected.kind === "local"
                  ? LOCAL_SWARM_ALIAS
                  : selected.url,
              path,
            );
      const resolved = await run.handler.resolveBundleReference(
        uri ?? spec.target,
        signal,
        selected.url,
      );
      if (resolved.swarm && resolved.swarm !== selected.url) throw denied;
      const bundleCid = CID.parse(resolved.cid).toV1().toString();
      const { schemaKey: inputSchema } = await validatedBundle(
        bundleCid,
        store,
        run.owner,
        signal,
      );
      let appCid = spec.appCid;
      if (!appCid) {
        const lookup = await this.ctx.createSwarmContext(() => {});
        try {
          const binding =
            selected.kind === "hub"
              ? await this.ctx.hubManager.resolveBinding(
                  selected.entry.alias,
                  inputSchema,
                  { signal },
                )
              : await swarmAssociation(
                  lookup,
                  selected.url,
                  inputSchema,
                  "local-first",
                );
          if (!binding)
            throw new EmbedSessionError(
              "EMBED_NO_APP_BOUND",
              "No App is bound to the input Schema.",
            );
          if (binding.argv.length !== 1 || binding.argv[0] !== "%")
            throw denied;
          appCid = binding.appCid;
          if (selected.kind === "hub")
            await this.ctx.hubManager.bridgeCidToStore(
              selected.entry,
              appCid,
              store,
              { signal },
            );
        } finally {
          await this.ctx.finishSwarmContext(lookup);
        }
      } else {
        if (CID.parse(appCid).toV1().toString() !== appCid) throw denied;
        const appRef = await run.handler.resolveBundleReference(
          appCid,
          signal,
          selected.url,
        );
        if (
          appRef.cid !== appCid ||
          (appRef.swarm && appRef.swarm !== selected.url)
        )
          throw denied;
      }
      appCid = CID.parse(appCid).toV1().toString();
      const configuredConsole = this.ctx.configuredConsoleCid();
      const canonicalConsole = configuredConsole
        ? CID.parse(configuredConsole).toV1().toString()
        : null;
      if (canonicalConsole !== null && appCid === canonicalConsole)
        throw denied;
      const app = await this.ctx.validatedAppCache.load(
        appCid,
        store,
        run.owner,
        signal,
      );
      if (!app.supportedSchemas.has(inputSchema)) throw denied;
      const parentOpenTarget = run.openTarget;
      const writable =
        !spec.readOnly &&
        path !== null &&
        parentOpenTarget?.writable === true &&
        parentOpenTarget.path === path &&
        parentOpenTarget.swarmUrl === selected.url &&
        parentOpenTarget.baseCid === bundleCid;
      signal.throwIfAborted();
      return Object.freeze({
        kind: uri ? "uri" : "cid",
        targetLabel: uri ?? bundleCid,
        normalizedTarget: uri ?? bundleCid,
        bundleCid,
        inputSchema,
        appCid,
        swarmUrl: selected.url,
        openTarget:
          writable && uri && path
            ? Object.freeze({
                uri,
                path,
                swarmUrl: selected.url,
                writable,
                initialCid: parentOpenTarget.baseCid,
              })
            : null,
        reuseKey: `scoped:${JSON.stringify([this.ctx.generation, runId, selected.url, path, bundleCid, inputSchema, appCid, ["%"], spec.readOnly, writable])}`,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (
        run.controller.signal.aborted ||
        this.ctx.activeRuns.get(runId)?.finished !== false
      )
        throw new EmbedSessionError(
          "EMBED_REVOKED",
          "The embedding run ended.",
        );
      if (
        (error instanceof HostError && error.code === "CANCELLED") ||
        (error instanceof Error && error.name === "AbortError")
      )
        throw error;
      if (error instanceof EmbedSessionError) throw error;
      throw denied;
    }
  }

  async retainEmbedSave(
    parentId: string,
    childId: string,
    cid: string,
    live: () => boolean,
    verified: () => void,
    retrying: boolean,
  ): Promise<void> {
    const parent = this.ctx.activeRuns.get(parentId);
    const child = this.ctx.activeRuns.get(childId);
    const failure = new EmbedSessionError(
      "EMBED_SAVE_FAILED",
      "Saved Bundle could not be handed to the parent.",
    );
    if (
      !parent ||
      !child ||
      !child.derived.has(cid) ||
      (!retrying && child.openTarget?.writable && child.cas?.cid !== cid)
    )
      throw failure;
    const check = () => {
      if (!live() || parent.finished || child.finished)
        throw new EmbedSessionError(
          "EMBED_REVOKED",
          "Save attachment was released.",
        );
    };
    check();
    const signal = parent.controller.signal;
    const content = await validatedBundle(
      cid,
      child.handler.store,
      child.owner,
      signal,
    );
    if (content.schemaKey !== child.inputSchema) throw failure;
    // Ownership.retain short-circuits roots already held by this run. Rewalk
    // the whole DAG in a fresh scope, including untouched attachment blocks.
    const reader = child.handler.store.scope();
    try {
      await reader.prepare(cid, { signal });
    } finally {
      await reader.close();
    }
    check();
    verified();
    if (!parent.retained.has(cid)) {
      if (parent.handler.store !== child.handler.store)
        await copyReachableBlocks(
          child.handler.store,
          parent.handler.store,
          CID.parse(cid),
          signal,
        );
      check();
      await validatedBundle(cid, parent.handler.store, parent.owner, signal);
      check();
      parent.retained.add(cid);
    }
  }

  async handleRunPrepare(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
    preResolved?: ResolvedOpenTarget,
    managed = false,
  ): Promise<unknown> {
    const origin = optionalString(body, "origin");
    if (origin !== "open" && origin !== "exec") {
      syntax('Field "origin" must be "open" or "exec".');
    }
    const history =
      optionalBoolean(body, "history") ??
      Boolean(this.ctx.configValue("history.enabled"));
    const retain =
      optionalBoolean(body, "retain") ??
      this.ctx.configValue("output.retention") === "history";
    const log = optionalBoolean(body, "log") ?? false;
    if (log && !history) {
      throw new HostError("Execution logging requires history.enabled=true.");
    }
    const raw = optionalBoolean(body, "raw") ?? false;
    const refresh = optionalBoolean(body, "refresh");
    const enableChannels = optionalBoolean(body, "enableChannels") ?? false;

    const swarm = optionalString(body, "swarm");
    const swarmExplicit =
      optionalBoolean(body, "swarmExplicit") ?? swarm !== undefined;
    const rawTarget = optionalString(body, "target");
    let appCid = optionalString(body, "appCid");
    const appLocalFallbackPath = optionalString(body, "appLocalFallbackPath");
    let argv = optionalStringArray(body, "argv") ?? [];
    let inputSchema = optionalString(body, "inputSchema");

    const store = await this.ctx.getStore();
    await recoverInactive(this.ctx.state, storeFactoryFor(store));

    const id = randomUUID();
    const session = `ipab-output:${this.ctx.state.identity}:${id}`;
    const owner = await Ownership.create(
      this.ctx.state,
      store,
      `run:${id}`,
      session,
    );
    const controller = new AbortController();
    const output = new OutputSpace(store, owner, session, controller.signal);
    const directory = join(this.ctx.state.directory, "runtime", id);
    const entryPath = join(directory, "app.cjs");
    let directoryCreated = false;
    let entryCreated = false;
    let localInputUsed = false;
    let resolvedAppCidForHistory: string | undefined;
    const startedAt = new Date().toISOString();

    const cleanupOnFailure = async (cause: unknown) => {
      if (entryCreated) await unlink(entryPath).catch(() => {});
      if (directoryCreated) await rmdir(directory).catch(() => {});
      if (history && resolvedAppCidForHistory) {
        const failedRecord: RunRecord = {
          id,
          origin,
          appCid: resolvedAppCidForHistory,
          argv,
          startedAt,
          endedAt: new Date().toISOString(),
          status: "failed",
          outputCid: null,
          appExitCode: null,
          error: {
            phase: cause instanceof HostError ? cause.phase : "validation",
            code: cause instanceof HostError ? cause.code : "OPERATION_FAILED",
            message: message(cause),
          },
          retention: { owned: false, state: "none" },
        };
        await saveHistory(this.ctx.state, store, failedRecord, retain).catch(
          () => {},
        );
      }
      await owner.release().catch(() => {});
    };

    const swarmCtx = await this.ctx.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });

    try {
      signal.throwIfAborted();

      // Resolve target if origin === "open"
      const explicitAppOverride = Boolean(appCid);
      let resolvedTargetCid: string | undefined;
      let preparedOpenTarget: PreparedOpenTarget | null = null;
      let resolvedLocalPath: string | null = null;
      let openTargetSwarmRef: string | undefined;
      if (origin === "open" && preResolved) {
        resolvedTargetCid = preResolved.bundleCid;
        appCid = preResolved.appCid;
        if (preResolved.inputSchema !== undefined) {
          inputSchema = preResolved.inputSchema;
        }
        preparedOpenTarget = preResolved.openTarget;
        localInputUsed = preResolved.kind === "local";
        if (preResolved.kind === "local") {
          resolvedLocalPath = preResolved.normalizedTarget;
        }
        await owner.retain([resolvedTargetCid], signal);
        if (!argv.length) {
          argv = [resolvedTargetCid];
        }
      } else if (origin === "open" && rawTarget) {
        const adapted = await this.adaptOpenDocumentInput({
          target: rawTarget,
          ...(swarm !== undefined ? { swarm } : {}),
          swarmExplicit,
        });
        const {
          resolvedSwarmTarget,
          fallbackSwarmUrl,
          openTargetSwarmRef: resolvedSwarmRef,
        } = await this.resolveOpenSwarmSelection({
          adapted,
          ...(swarm !== undefined ? { swarm } : {}),
          swarmExplicit,
        });
        openTargetSwarmRef = resolvedSwarmRef;
        const registrySwarm = resolvedSwarmTarget?.url;
        let resolvedOuterTargetCid: string | undefined;
        if (adapted.kind === "local") {
          localInputUsed = true;
          resolvedLocalPath = adapted.localInput.path;
          resolvedTargetCid = await snapshotLocalBundle(
            adapted.localInput,
            owner,
            session,
            {
              signal,
              diagnostic: (text) => {
                diagnostic(text);
              },
            },
          );
        } else if (
          resolvedSwarmTarget?.kind === "hub" &&
          adapted.kind !== "builtin"
        ) {
          if (adapted.kind === "named") {
            const resolved = await this.ctx.hubManager.resolvePath(
              resolvedSwarmTarget.entry.alias,
              adapted.named.name,
              {
                ...(refresh !== undefined ? { refresh } : {}),
                signal,
              },
            );
            const unwrapped = await this.resolveHubOpenCid(
              resolvedSwarmTarget.entry,
              resolved.cid,
              store,
              raw,
              signal,
            );
            resolvedOuterTargetCid = unwrapped.targetCid;
            resolvedTargetCid = unwrapped.cid;
          } else {
            await this.ctx.hubManager.bridgeCidToStore(
              resolvedSwarmTarget.entry,
              adapted.cid,
              store,
              { signal },
            );
            resolvedTargetCid = adapted.cid;
          }
        } else {
          const resolved = await resolveReference(
            swarmCtx,
            adapted.effectiveTarget,
            fallbackSwarmUrl,
            (localRef) => this.ctx.state.resolve(localRef),
            raw,
            "local-first",
          );
          resolvedOuterTargetCid = CID.parse(resolved.targetCid)
            .toV1()
            .toString();
          resolvedTargetCid = resolved.cid;
        }
        const content = await validatedBundle(
          resolvedTargetCid,
          swarmCtx.store,
          owner,
        );
        inputSchema ??= content.schemaKey;

        if (adapted.kind === "named" && resolvedTargetCid) {
          const canonicalBundleCid = CID.parse(resolvedTargetCid)
            .toV1()
            .toString();
          const built = await this.buildNamedOpenTarget({
            swarmCtx,
            openSwarmTarget:
              resolvedSwarmTarget ??
              (await this.ctx.resolveTargetSwarm(
                adapted.named.swarm ?? swarm ?? LOCAL_SWARM_ALIAS,
              )),
            namedPath: adapted.named.name,
            resolvedOuterTargetCid,
            canonicalBundleCid,
            signal,
          });
          preparedOpenTarget = built.openTarget;
        }

        if (!appCid) {
          if (!registrySwarm)
            throw new HostError(
              "Open requires a selected Swarm to resolve the bound App. Select a Swarm or specify an explicit App.",
            );
          let association: Association | undefined;
          if (resolvedSwarmTarget.kind === "hub") {
            association = await this.ctx.hubManager.resolveBinding(
              resolvedSwarmTarget.entry.alias,
              inputSchema,
              { signal },
            );
            if (association) {
              await this.ctx.hubManager.bridgeCidToStore(
                resolvedSwarmTarget.entry,
                association.appCid,
                swarmCtx.store,
                { signal },
              );
            } else {
              association = await swarmAssociation(
                swarmCtx,
                LOCAL_SWARM_URL,
                inputSchema,
                "local-first",
              );
            }
          } else {
            association = await swarmAssociation(
              swarmCtx,
              registrySwarm,
              inputSchema,
              "local-first",
            );
          }
          if (!association) {
            throw new HostError(
              `No App registered for Schema ${inputSchema} in Swarm ${registrySwarm}. Use ipab register set ${inputSchema} APP_CID --swarm ${registrySwarm} or ipab exec.`,
              1,
              "NO_ASSOCIATION",
              "validation",
            );
          }
          if (association.argv.length !== 1 || association.argv[0] !== "%") {
            throw new HostError(
              "Custom per-association argv is unsupported; adapt the App to accept only the content CID or use ipab exec APP_CID ARGS.",
            );
          }
          appCid = association.appCid;
        }
        if (!argv.length) {
          argv = [resolvedTargetCid];
        }
      }

      if (!appCid) {
        syntax(
          'Field "appCid" is required for exec (or open without registration).',
        );
      }

      if (origin === "exec" || (explicitAppOverride && !preResolved)) {
        const effectiveAppSwarm = swarmExplicit
          ? swarm
          : (openTargetSwarmRef ?? swarm);
        const resolvedApp = await this.ctx.resolveAppReference({
          app: appCid,
          ...(effectiveAppSwarm !== undefined
            ? { swarm: effectiveAppSwarm }
            : {}),
          swarmExplicit,
          allowLocalSwarmFallback: true,
          ...(appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath }
            : {}),
          ...(refresh !== undefined ? { refresh } : {}),
          raw,
          signal,
          diagnostic,
          context: swarmCtx,
          store,
          owner,
          snapshotSession: session,
        });
        if (!resolvedApp.cid) {
          throw new HostError(
            `Unable to resolve App reference "${appCid}".`,
            1,
            "NOT_FOUND",
            "validation",
          );
        }
        if (resolvedApp.localInputUsed) {
          localInputUsed = true;
        }
        appCid = resolvedApp.cid;
      } else {
        appCid = exactCid(appCid);
      }

      resolvedAppCidForHistory = appCid;
      const app = await this.ctx.validatedAppCache.load(
        appCid,
        swarmCtx.store,
        owner,
        signal,
      );
      if (origin === "open" && !app.supportedSchemas.has(inputSchema ?? "")) {
        throw new HostError(
          `Registered App ${appCid} does not declare support for Schema ${inputSchema ?? "(missing)"}. Rebuild the App with this complete definition in ipab.yaml supportedSchemas and update its pin/register association, or use ipab exec explicitly.`,
          1,
          "APP_SCHEMA_UNSUPPORTED",
          "validation",
        );
      }

      const runtimeDir = join(this.ctx.state.directory, "runtime");
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      await mkdir(directory, { mode: 0o700 });
      directoryCreated = true;
      await writeFile(entryPath, app.source, { flag: "wx", mode: 0o600 });
      entryCreated = true;

      const selection =
        preResolved?.swarmUrl ?? preparedOpenTarget?.swarmUrl ?? swarm;
      const selectedSwarmTarget = selection
        ? await this.ctx.resolveTargetSwarm(selection)
        : undefined;
      const resolveBundleRef = async (
        reference: string,
        reqSignal: AbortSignal,
        preferredSwarm?: string,
      ) => {
        reqSignal.throwIfAborted();
        const named = parseNameReference(reference);
        const refSwarmTarget = named?.swarm
          ? await this.ctx.resolveTargetSwarm(named.swarm)
          : preferredSwarm
            ? await this.ctx.resolveTargetSwarm(preferredSwarm)
            : selectedSwarmTarget;
        if (named && refSwarmTarget?.kind === "hub") {
          const resolved = await this.ctx.hubManager.resolvePath(
            refSwarmTarget.entry.alias,
            named.name,
            {
              ...(refresh !== undefined ? { refresh } : {}),
              signal: reqSignal,
            },
          );
          await this.ctx.hubManager.bridgeCidToStore(
            refSwarmTarget.entry,
            resolved.cid,
            store,
            { signal: reqSignal },
          );
          reqSignal.throwIfAborted();
          return {
            cid: resolved.cid,
            targetCid: resolved.cid,
            swarm: refSwarmTarget.url,
          };
        }
        const lookup = await this.ctx.createSwarmContext(diagnostic, {
          forceRefresh: refresh,
        });
        try {
          const targetSwarm =
            refSwarmTarget && refSwarmTarget.kind !== "hub"
              ? refSwarmTarget.url
              : undefined;
          const doResolve = (source: string | undefined) =>
            resolveReference(
              lookup,
              reference,
              source,
              (localRef) => this.ctx.state.resolve(localRef),
              false,
              "local-first",
            );
          let resolved;
          try {
            resolved = await doResolve(named ? targetSwarm : undefined);
          } catch (cause) {
            let failure: unknown = cause;
            for (
              let depth = 0;
              depth < 8 && failure instanceof ContentBundleError;
              depth++
            ) {
              failure = failure.cause;
            }
            const isMissingBlock =
              failure instanceof ContentError &&
              failure.code === "missing_block";
            if (!named && isMissingBlock && refSwarmTarget?.kind === "hub") {
              const bareCid = tryParseCid(
                reference.trim().replace(/^ipfs:\/\//i, ""),
              );
              if (bareCid) {
                reqSignal.throwIfAborted();
                await this.ctx.hubManager.bridgeCidToStore(
                  refSwarmTarget.entry,
                  bareCid,
                  store,
                  { signal: reqSignal },
                );
                reqSignal.throwIfAborted();
                resolved = await doResolve(undefined);
                reqSignal.throwIfAborted();
                return {
                  ...resolved,
                  swarm: refSwarmTarget.url,
                };
              }
            }
            if (named || !targetSwarm || !isMissingBlock) {
              throw cause;
            }
            reqSignal.throwIfAborted();
            resolved = await doResolve(targetSwarm);
          }
          reqSignal.throwIfAborted();
          return {
            ...resolved,
            ...(targetSwarm ? { swarm: targetSwarm } : {}),
          };
        } finally {
          await this.ctx.finishSwarmContext(lookup);
        }
      };

      const consoleGrant = createConsoleGrant({
        runId: id,
        appCid,
        currentConfiguredConsoleCid: this.ctx.configuredConsoleCid(),
        generation: this.ctx.generation,
      });
      const resolveConsoleParentSessionId = (): string => {
        const session = this.ctx.sessionRegistry.findSessionByRunId(id);
        if (!session) {
          throw new EmbedSessionError(
            "EMBED_SESSION_UNAVAILABLE",
            `No active System Console session is bound to run "${id}".`,
            { runId: id },
          );
        }
        return session.sessionId;
      };
      const consoleHandlers = consoleGrant
        ? {
            query: (request: unknown, reqSignal: AbortSignal) =>
              this.ctx.systemConsole.query(consoleGrant, request, reqSignal),
            refresh: (request: unknown, reqSignal: AbortSignal) =>
              this.ctx.systemConsole.refresh(consoleGrant, request, reqSignal),
            closePreview: (request: unknown, reqSignal: AbortSignal) =>
              this.ctx.systemConsole.closePreview(
                consoleGrant,
                request,
                reqSignal,
              ),
            closeCommit: (request: unknown, reqSignal: AbortSignal) =>
              this.ctx.systemConsole.closeCommit(
                consoleGrant,
                request,
                reqSignal,
              ),
            setSessionNote: (request: unknown, reqSignal: AbortSignal) =>
              this.ctx.systemConsole.setSessionNote(
                consoleGrant,
                request,
                reqSignal,
              ),
            embedOpen: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.ctx.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.ctx.sessionRegistry.embedManager.openEmbed(
                resolveConsoleParentSessionId(),
                request as EmbedSessionOpenRequest,
                { kind: "privileged-console" },
                reqSignal,
                () => this.ctx.sessionRegistry.isSessionEmbedCapable(id),
              );
            },
            embedDetach: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.ctx.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.ctx.sessionRegistry.embedManager.detachEmbed(
                resolveConsoleParentSessionId(),
                request as EmbedDetachRequest,
              );
            },
            embedRpc: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.ctx.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.ctx.sessionRegistry.embedManager.handleEmbedRpc(
                resolveConsoleParentSessionId(),
                request as EmbedRpcRequest,
              );
            },
            embedEvents: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.ctx.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.ctx.sessionRegistry.embedManager.pollEmbedEvents(
                resolveConsoleParentSessionId(),
                request as EmbedEventsRequest,
                reqSignal,
              );
            },
          }
        : undefined;
      const draftTarget =
        origin === "open"
          ? resolveOpenDraftTarget({
              openTarget: preparedOpenTarget,
              localPath: resolvedLocalPath,
              bundleCid: resolvedTargetCid ?? null,
            })
          : null;
      if (draftTarget) {
        if (this.ctx.runDraftTargets.size > 256) {
          const oldestKey = this.ctx.runDraftTargets.keys().next().value;
          if (oldestKey !== undefined)
            this.ctx.runDraftTargets.delete(oldestKey);
        }
        this.ctx.runDraftTargets.set(id, draftTarget);
      }
      const clearOpenDraftForTarget = async (): Promise<void> => {
        if (!draftTarget) return;
        this.ctx.state.deleteOpenDraft(draftTarget.targetKey);
        try {
          await this.ctx.handleSwarmFsRm(
            {
              kind: "fs",
              swarm: LOCAL_SWARM_ALIAS,
              path: draftTarget.draftPath,
            },
            diagnostic,
          );
        } catch (cause) {
          if (!(
            cause instanceof HostError && cause.code === "PATH_NOT_FOUND"
          )) {
            throw cause;
          }
        }
        this.ctx.sessionRegistry.notifyPendingDraft(id, null);
      };

      let lastReportedConfirmedCid: string | null = resolvedTargetCid
        ? CID.parse(resolvedTargetCid).toV1().toString()
        : null;
      const reportOpenSession = (
        report: unknown,
        reqSignal: AbortSignal,
      ): Promise<void> => {
        reqSignal.throwIfAborted();
        if (report && typeof report === "object" && !Array.isArray(report)) {
          const parsedReport = report as OpenSessionMetadataReportInput;
          this.ctx.sessionRegistry.reportOpenSessionMetadata(id, parsedReport);
          if (
            typeof parsedReport.confirmedCid === "string" &&
            parsedReport.confirmedCid.length > 0 &&
            parsedReport.confirmedCid !== lastReportedConfirmedCid &&
            parsedReport.dirty === false
          ) {
            lastReportedConfirmedCid = parsedReport.confirmedCid;
            void clearOpenDraftForTarget().catch(() => {});
          }
        }
        return Promise.resolve();
      };

      const liveOpenTarget: (PreparedOpenTarget & { baseCid: string }) | null =
        preparedOpenTarget
          ? { ...preparedOpenTarget, baseCid: preparedOpenTarget.initialCid }
          : null;
      const knownBundleCids = new Set<string>(
        resolvedTargetCid
          ? [CID.parse(resolvedTargetCid).toV1().toString()]
          : [],
      );
      const getOpenTarget = (
        reqSignal: AbortSignal,
      ): Promise<OpenTargetDescriptor | null> => {
        reqSignal.throwIfAborted();
        if (!liveOpenTarget) return Promise.resolve(null);
        return Promise.resolve({
          uri: liveOpenTarget.uri,
          writable: liveOpenTarget.writable,
          baseCid: liveOpenTarget.baseCid,
        });
      };
      const saveOpenTarget = async (
        params: { readonly cid: string; readonly expectCid: string },
        reqSignal: AbortSignal,
      ): Promise<SaveOpenTargetResult> => {
        reqSignal.throwIfAborted();
        if (!liveOpenTarget || !liveOpenTarget.writable) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Current session does not have a writable open target.",
          );
        }
        let canonicalCid: string;
        let canonicalExpectCid: string;
        try {
          canonicalCid = CID.parse(params.cid).toV1().toString();
          canonicalExpectCid = CID.parse(params.expectCid).toV1().toString();
        } catch (cause) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "saveOpenTarget requires valid canonical CIDs.",
            { cause },
          );
        }
        if (!knownBundleCids.has(canonicalCid)) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            `Refusing to save CID "${canonicalCid}": CID was not opened or derived in this session.`,
          );
        }
        try {
          await this.ctx.handleSwarmFsSet(
            {
              kind: "fs",
              swarm: liveOpenTarget.swarmUrl,
              path: liveOpenTarget.path,
              cid: canonicalCid,
              expect: canonicalExpectCid,
            },
            diagnostic,
            reqSignal,
          );
          const savedTargetCid = canonicalCid;
          liveOpenTarget.baseCid = savedTargetCid;
          const active = this.ctx.activeRuns.get(id);
          if (active) active.cas = { cid: canonicalCid };
          lastReportedConfirmedCid = canonicalCid;
          this.ctx.sessionRegistry.notifyOpenTargetSaved(
            id,
            savedTargetCid,
            canonicalCid,
          );
          await clearOpenDraftForTarget().catch(() => {});
          return {
            status: "saved",
            uri: liveOpenTarget.uri,
            cid: savedTargetCid,
            previousCid: canonicalExpectCid,
          };
        } catch (cause) {
          if (isCasConflictError(cause)) {
            let remoteCid: string | null = null;
            const hubEntry = await this.ctx.hubManager.resolve(
              liveOpenTarget.swarmUrl,
            );
            if (hubEntry) {
              try {
                const stat = await this.ctx.hubManager.fsStat(hubEntry.alias, {
                  path: liveOpenTarget.path,
                  refresh: true,
                  signal: reqSignal,
                });
                remoteCid = stat.cid;
              } catch {
                // Path may have been removed concurrently; keep remoteCid = null.
              }
              if (remoteCid) {
                const resolvedRemoteCid = remoteCid;
                await this.resolveHubOpenCid(
                  hubEntry,
                  resolvedRemoteCid,
                  store,
                  false,
                  reqSignal,
                ).catch(() => {});
                await validatedBundle(
                  resolvedRemoteCid,
                  store,
                  owner,
                  reqSignal,
                ).catch(async () => {
                  await owner
                    .retain([resolvedRemoteCid], reqSignal)
                    .catch(() => {});
                });
              }
            } else {
              const refreshRemote = !isLocalSwarm(liveOpenTarget.swarmUrl);
              const lookup = await this.ctx.createSwarmContext(diagnostic, {
                forceRefresh: refreshRemote,
              });
              try {
                try {
                  const stat = await statSwarmFsPath(
                    lookup,
                    liveOpenTarget.swarmUrl,
                    liveOpenTarget.path,
                    {
                      mode: "local-first",
                      forceRefresh: refreshRemote,
                    },
                  );
                  remoteCid = stat.cid ?? null;
                } catch {
                  // Path may have been removed concurrently; keep remoteCid = null.
                }
                if (remoteCid) {
                  const resolvedRemoteCid = remoteCid;
                  await validatedBundle(
                    resolvedRemoteCid,
                    lookup.store,
                    owner,
                    reqSignal,
                  ).catch(async () => {
                    await owner
                      .retain([resolvedRemoteCid], reqSignal)
                      .catch(() => {});
                  });
                }
              } finally {
                await this.ctx.finishSwarmContext(lookup);
              }
            }
            return {
              status: "conflict",
              uri: liveOpenTarget.uri,
              baseCid: canonicalExpectCid,
              localCid: canonicalCid,
              remoteCid,
            };
          }
          throw new IpabAbiError("OPERATION_FAILED", message(cause), { cause });
        }
      };
      const saveOpenDraft = async (
        params: {
          readonly baseCid: string;
          readonly draftCid: string;
          readonly revision: number;
        },
        reqSignal: AbortSignal,
      ): Promise<SaveOpenDraftResult> => {
        reqSignal.throwIfAborted();
        if (!draftTarget) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Current session does not support open draft persistence.",
          );
        }
        let canonicalBaseCid: string;
        let canonicalDraftCid: string;
        try {
          canonicalBaseCid = CID.parse(params.baseCid).toV1().toString();
          canonicalDraftCid = CID.parse(params.draftCid).toV1().toString();
        } catch (cause) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "saveOpenDraft requires valid canonical CIDs.",
            { cause },
          );
        }
        if (!knownBundleCids.has(canonicalDraftCid)) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            `Refusing to save draft CID "${canonicalDraftCid}": CID was not opened or derived in this session.`,
          );
        }
        const tDraftStart = beginShutdownSpan();
        const tValidate = tDraftStart;
        const provenSchemaKey =
          derivedSchemaProofs.has(canonicalDraftCid) &&
          owner.hasRetained(canonicalDraftCid)
            ? derivedSchemaProofs.get(canonicalDraftCid)
            : undefined;
        const draftSchemaKey =
          provenSchemaKey ??
          (await validatedBundle(canonicalDraftCid, store, owner, reqSignal))
            .schemaKey;
        endShutdownSpan(tValidate, {
          sessionId: id,
          runId: id,
          operation: "saveOpenDraft",
          phase: provenSchemaKey !== undefined ? "validate_reused" : "validate",
          ok: true,
        });
        if (inputSchema && draftSchemaKey !== inputSchema) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            `Refusing to save draft CID "${canonicalDraftCid}": schema "${draftSchemaKey}" does not match session schema "${inputSchema}".`,
          );
        }
        const tFsSet = beginShutdownSpan();
        let postCasStaleError: HostError | undefined;
        try {
          await this.ctx.handleSwarmFsSet(
            {
              kind: "fs",
              swarm: LOCAL_SWARM_ALIAS,
              path: draftTarget.draftPath,
              cid: canonicalDraftCid,
              replace: true,
            },
            diagnostic,
            reqSignal,
          );
        } catch (cause) {
          // If HEAD already committed (PIN_STALE) when reqSignal aborted right after CAS,
          // still reconcile matching open_drafts metadata so local Swarm & SQLite stay coherent.
          if (cause instanceof HostError && cause.code === "PIN_STALE") {
            postCasStaleError = cause;
          } else {
            throw cause;
          }
        }
        endShutdownSpan(tFsSet, {
          sessionId: id,
          runId: id,
          operation: "saveOpenDraft",
          phase: "fs_set",
          ok: postCasStaleError === undefined,
        });
        const tRow = beginShutdownSpan();
        const updatedAt = new Date().toISOString();
        this.ctx.state.upsertOpenDraft({
          targetKey: draftTarget.targetKey,
          draftPath: draftTarget.draftPath,
          targetUri: liveOpenTarget?.uri ?? null,
          appCid: appCid ?? "",
          baseCid: canonicalBaseCid,
          draftCid: canonicalDraftCid,
          revision: params.revision,
          updatedAt,
        });
        endShutdownSpan(tRow, {
          sessionId: id,
          runId: id,
          operation: "saveOpenDraft",
          phase: "draft_row",
          ok: true,
        });
        endShutdownSpan(tDraftStart, {
          sessionId: id,
          runId: id,
          operation: "saveOpenDraft",
          phase: "total",
          ok: postCasStaleError === undefined,
        });
        const remoteCid =
          liveOpenTarget?.baseCid ??
          (resolvedTargetCid
            ? CID.parse(resolvedTargetCid).toV1().toString()
            : canonicalBaseCid);
        this.ctx.sessionRegistry.notifyPendingDraft(id, {
          baseCid: canonicalBaseCid,
          draftCid: canonicalDraftCid,
          remoteCid,
          updatedAt,
        });
        if (postCasStaleError !== undefined) {
          throw postCasStaleError;
        }
        return {
          status: "saved",
          draftPath: `ipab://${LOCAL_SWARM_ALIAS}/${draftTarget.draftPath}`,
        };
      };
      const getOpenDraft = async (
        reqSignal: AbortSignal,
      ): Promise<OpenPendingDraftDescriptor | null> => {
        reqSignal.throwIfAborted();
        if (!draftTarget || !resolvedTargetCid) return null;
        const record = this.ctx.state.getOpenDraft(draftTarget.targetKey);
        if (!record) return null;
        try {
          await store.block.get(record.draftCid, { signal: reqSignal });
        } catch {
          return null;
        }
        await owner.retain([record.draftCid], reqSignal).catch(() => {});
        const remoteCid =
          liveOpenTarget?.baseCid ??
          CID.parse(resolvedTargetCid).toV1().toString();
        const pending: OpenPendingDraftDescriptor = {
          baseCid: record.baseCid,
          draftCid: record.draftCid,
          remoteCid,
          updatedAt: record.updatedAt,
        };
        this.ctx.sessionRegistry.notifyPendingDraft(id, pending);
        return pending;
      };
      const clearOpenDraft = async (reqSignal: AbortSignal): Promise<void> => {
        reqSignal.throwIfAborted();
        await clearOpenDraftForTarget();
      };
      const derived = new Set<string>();
      const derivedSchemaProofs = new Map<string, string>();
      const onDerivedBundle = (
        derivedCid: string,
        schemaKey?: string,
      ): void => {
        try {
          const canonical = CID.parse(derivedCid).toV1().toString();
          derived.add(canonical);
          knownBundleCids.add(canonical);
          if (schemaKey !== undefined && owner.hasRetained(canonical)) {
            derivedSchemaProofs.set(canonical, schemaKey);
          }
        } catch {
          knownBundleCids.add(derivedCid);
        }
      };

      const ensureCidAvailable =
        selectedSwarmTarget?.kind === "hub"
          ? async (
              cid: string,
              reqSignal: AbortSignal,
              options?: { readonly force?: boolean },
            ): Promise<void> => {
              reqSignal.throwIfAborted();
              const canonical = CID.parse(cid).toV1().toString();
              if (!options?.force) {
                try {
                  await store.block.get(canonical, { signal: reqSignal });
                  return;
                } catch {
                  reqSignal.throwIfAborted();
                }
              }
              await this.ctx.hubManager.bridgeCidToStore(
                selectedSwarmTarget.entry,
                canonical,
                store,
                { signal: reqSignal },
              );
            }
          : undefined;

      const handler = new ContextHandler({
        store,
        owner,
        output,
        appCid,
        resolveBundleReference: resolveBundleRef,
        ...(ensureCidAvailable !== undefined ? { ensureCidAvailable } : {}),
        supportedTypes: app.supportedSchemas,
        ...(consoleHandlers !== undefined ? { consoleHandlers } : {}),
        reportOpenSession,
        getOpenTarget,
        saveOpenTarget,
        saveOpenDraft,
        getOpenDraft,
        clearOpenDraft,
        onDerivedBundle,
        enableChannels: managed || enableChannels,
        grantedCapabilities: new Set(
          consoleGrant ? [] : [IPAB_EMBED_CAPABILITY],
        ),
      });

      const record: RunRecord = {
        id,
        origin,
        appCid,
        argv,
        startedAt,
        endedAt: "",
        status: "failed",
        outputCid: null,
        appExitCode: null,
        ...(log ? { log: "incomplete" as const } : {}),
        error: null,
        retention: { owned: false, state: "none" },
      };

      this.ctx.activeRuns.set(id, {
        id,
        record,
        owner,
        output,
        handler,
        controller,
        directory,
        entryPath,
        directoryCreated,
        entryCreated,
        history,
        retain,
        log,
        finished: false,
        phase: "prepared",
        inputCid: resolvedTargetCid ?? null,
        openTarget: liveOpenTarget,
        knownBundleCids,
        derived,
        retained: new Set(),
        inputSchema,
        selectedSwarm: selectedSwarmTarget?.url,
        consoleGrant,
        managed,
        cas: null,
        pid: null,
        historyWriteError: null,
      });

      return {
        runId: id,
        origin,
        appCid,
        entryPath,
        argv,
        localInput: localInputUsed,
        ...(resolvedTargetCid ? { targetCid: resolvedTargetCid } : {}),
        ...(inputSchema ? { inputSchema } : {}),
        openTarget: preparedOpenTarget,
        supportedSchemas: [...app.supportedSchemas],
        logConfig: log
          ? { enabled: true, stateDir: this.ctx.state.directory, runId: id }
          : { enabled: false },
      };
    } catch (cause) {
      await cleanupOnFailure(cause);
      throw cause;
    } finally {
      await this.ctx.finishSwarmContext(swarmCtx);
    }
  }

  async handleRunIpc(
    runId: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const session = this.ctx.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    if (session.phase === "prepared") {
      session.phase = "running";
    }
    const operation = requireString(body, "operation");
    const args = decodeIpcValue(body.args);
    const combinedSignal = AbortSignal.any([signal, session.controller.signal]);
    const result = await session.handler.handle(
      operation,
      args,
      combinedSignal,
    );
    if (combinedSignal.aborted) {
      if (operation === "read") {
        await session.handler.cancelRead(Number(result), combinedSignal.reason);
      }
      if (
        ["link", "beginOpenSession", "cancelOpenSession"].includes(operation)
      ) {
        session.output.fail(combinedSignal.reason);
      }
      if (operation === "submitBundleResult") {
        session.output.discardBundleResult();
      }
      combinedSignal.throwIfAborted();
    }
    return { result: encodeIpcValue(result) };
  }

  async handleRunChannelOpen(
    runId: string,
    body: Record<string, unknown>,
  ): Promise<{
    readonly channelId: string;
    readonly maxFrameBytes: number;
    readonly sessionId: string;
    readonly browserHostPath: string | null;
  }> {
    const session = this.ctx.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    if (session.phase === "prepared") {
      session.phase = "running";
    }
    if (session.managed || !session.handler.enableChannels) {
      throw new HostError(
        "Channels are not supported in this execution mode.",
        1,
        "CHANNEL_UNSUPPORTED",
        "execution",
      );
    }
    const name = requireString(body, "name");
    if (!isValidChannelName(name)) {
      throw new HostError(
        `Invalid channel name: ${name}.`,
        1,
        "OPERATION_FAILED",
        "execution",
      );
    }
    if (
      name === IPAB_EMBED_CHANNEL_NAME &&
      !session.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY)
    ) {
      throw new HostError(
        "Missing session.embed grant.",
        1,
        "CHANNEL_FORBIDDEN",
        "execution",
      );
    }
    if (
      name !== IPAB_MCP_CHANNEL_NAME &&
      name !== IPAB_EMBED_CHANNEL_NAME &&
      name !== IPAB_STATIC_CHANNEL_NAME
    ) {
      throw new HostError(
        `Channel "${name}" is not supported by this host.`,
        1,
        "CHANNEL_UNSUPPORTED",
        "execution",
      );
    }
    session.channels ??= new Map();
    for (const existing of session.channels.values()) {
      if (existing.name === name && !existing.endpoint.closed) {
        throw new HostError(
          `Channel "${name}" is already open for this run.`,
          1,
          "CHANNEL_ALREADY_OPEN",
          "execution",
        );
      }
    }
    const seq = (session.channelSequence ?? 0) + 1;
    session.channelSequence = seq;
    const channelId = `ch-${String(seq)}`;
    const maxFrameBytes = IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES;
    const channel = createBridgedRunChannel({
      channelId,
      name,
      maxFrameBytes,
    });
    session.channels.set(channelId, channel);
    if (name === IPAB_EMBED_CHANNEL_NAME) {
      try {
        await this.ctx.sessionRegistry.reserveCliEmbedParent({
          runId,
          mode: session.record.origin,
          appCid: session.record.appCid,
          target: session.inputCid,
          bundleCid: session.inputCid,
        });
        if (
          this.ctx.activeRuns.get(runId)?.finished !== false ||
          channel.endpoint.closed
        )
          throw new EmbedSessionError("EMBED_REVOKED", "Run closed.");
        channel.sessionId = runId;
        await this.ctx.sessionRegistry
          .createEmbedChannel(runId)
          .onOpen(channel.endpoint, {
            appCid: session.record.appCid,
            signal: session.controller.signal,
          });
        return {
          channelId,
          maxFrameBytes,
          sessionId: runId,
          browserHostPath: null,
        };
      } catch (error) {
        channel.closeFromRemote("Embed registration failed.");
        session.channels.delete(channelId);
        throw error;
      }
    }
    if (name === IPAB_STATIC_CHANNEL_NAME) {
      const metadata =
        body.metadata &&
        typeof body.metadata === "object" &&
        !Array.isArray(body.metadata)
          ? (body.metadata as Record<string, unknown>)
          : undefined;
      try {
        if (
          this.ctx.activeRuns.get(runId)?.finished !== false ||
          channel.endpoint.closed
        ) {
          throw new HostError(
            "Run is no longer active.",
            1,
            "RUN_CLOSED",
            "execution",
          );
        }
        channel.sessionId = runId;
        await this.ctx.sessionRegistry
          .createStaticContentChannel(runId, runId)
          .onOpen(channel.endpoint, {
            appCid: session.record.appCid,
            ...(metadata !== undefined ? { metadata } : {}),
            signal: session.controller.signal,
          });
        return {
          channelId,
          maxFrameBytes,
          sessionId: runId,
          browserHostPath: null,
        };
      } catch (error) {
        channel.closeFromRemote("Static content registration failed.");
        session.channels.delete(channelId);
        throw error;
      }
    }

    const metadata =
      body.metadata &&
      typeof body.metadata === "object" &&
      !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : undefined;
    const target = optionalString(body, "target");
    const pid = optionalNumber(body, "pid");
    if (pid !== undefined) {
      session.pid = pid;
    }
    const readOnly = optionalBoolean(body, "readOnly");
    const capabilities = Array.isArray(body.capabilities)
      ? body.capabilities.filter(
          (item): item is string => typeof item === "string",
        )
      : undefined;

    try {
      const registered =
        await this.ctx.sessionRegistry.registerCliChannelSession({
          mode: session.record.origin,
          runId,
          channelEndpoint: channel.endpoint,
          metadata,
          target: target ?? session.inputCid ?? null,
          bundleCid: session.inputCid ?? null,
          appCid: session.record.appCid,
          pid: pid ?? session.pid ?? null,
          readOnly: readOnly ?? session.record.origin === "exec",
          ...(capabilities !== undefined ? { capabilities } : {}),
        });
      channel.sessionId = registered.session.sessionId;
      return {
        channelId,
        maxFrameBytes,
        sessionId: registered.session.sessionId,
        browserHostPath: registered.browserHostPath,
      };
    } catch (cause) {
      channel.closeFromRemote("Session registration failed.");
      session.channels.delete(channelId);
      throw cause;
    }
  }

  async handleRunChannelStream(
    runId: string,
    channelId: string,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.ctx.activeRuns.get(runId);
    const channel =
      session && !session.finished
        ? session.channels?.get(channelId)
        : undefined;
    if (!channel) {
      const { status, payload } = errorToPayload(
        new HostError(
          `Active channel "${channelId}" not found for run "${runId}".`,
          1,
          "NOT_FOUND",
          "execution",
        ),
      );
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(JSON.stringify(payload));
      return;
    }
    const combinedSignal = AbortSignal.any([
      signal,
      session!.controller.signal,
    ]);
    if (channel.name === IPAB_MCP_CHANNEL_NAME && channel.sessionId) {
      queueMicrotask(() => {
        void this.ctx.sessionRegistry
          .ensureSessionReady(channel.sessionId)
          .catch(() => {});
      });
    }
    await channel.attachStream(response, combinedSignal);
    if (!session!.finished && signal.aborted) {
      channel.closeFromRemote("CLI channel stream disconnected.");
      if (
        channel.name === IPAB_MCP_CHANNEL_NAME &&
        channel.sessionId &&
        !this.ctx.closing &&
        !this.ctx.sessionRegistry.isShuttingDown()
      ) {
        await this.ctx.sessionRegistry.disconnectSession(
          channel.sessionId,
          "CLI channel stream disconnected.",
        );
      }
    }
  }

  handleRunChannelMessage(
    runId: string,
    channelId: string,
    body: Record<string, unknown>,
  ): { readonly ok: true } {
    const session = this.ctx.activeRuns.get(runId);
    const channel =
      session && !session.finished
        ? session.channels?.get(channelId)
        : undefined;
    if (!channel) {
      throw new HostError(
        `Active channel "${channelId}" not found for run "${runId}".`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    try {
      validateChannelPayload(body.payload, channel.maxFrameBytes);
    } catch (cause) {
      channel.closeFromRemote("Invalid channel payload.");
      throw new HostError(
        message(cause),
        1,
        "INVALID_CHANNEL_PAYLOAD",
        "execution",
      );
    }
    channel.deliverInbound(body.payload as JsonRpcMessage);
    return { ok: true };
  }

  handleRunChannelClose(
    runId: string,
    channelId: string,
    body: Record<string, unknown>,
  ): { readonly ok: true } {
    const session = this.ctx.activeRuns.get(runId);
    const channel = session?.channels?.get(channelId);
    if (channel) {
      const reason = optionalString(body, "reason");
      channel.closeFromRemote(reason);
      session?.channels?.delete(channelId);
    }
    return { ok: true };
  }

  async handleRunFinish(
    runId: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const session = this.ctx.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    const code =
      body.code === null || body.code === undefined
        ? null
        : typeof body.code === "number"
          ? body.code
          : syntax('Field "code" must be a number or null.');
    const procSignal = optionalString(body, "signal") ?? null;
    const logComplete = optionalBoolean(body, "logComplete");
    const logFailure = optionalString(body, "logFailure");
    const fatalError = optionalString(body, "fatalError");
    const cancellation = optionalNumber(body, "cancellation") ?? 0;
    session.finished = true;
    const embedCleanup = this.ctx.sessionRegistry.endEmbedScope(session.id);

    const { record, output, handler } = session;
    record.appExitCode = code;
    let exitCode: number;
    let phase = "execution";

    try {
      await embedCleanup;
      if (session.log) {
        if (logFailure) {
          throw new HostError(
            `Execution logging failed: ${logFailure}`,
            1,
            "LOG_FAILED",
            "logging",
          );
        }
        record.log = logComplete ? "complete" : "incomplete";
      }
      if (session.contextServer) {
        await session.contextServer.close();
      }
      await handler.close();
      if (fatalError && !cancellation) {
        throw new HostError(fatalError, 1, "EXECUTION_FAILED", "execution");
      }
      if (
        procSignal &&
        !cancellation &&
        !isExternalInterruption(code, procSignal)
      ) {
        throw new HostError(
          `App terminated by ${procSignal}.`,
          1,
          "APP_EXIT",
          "execution",
        );
      }
      if (cancellation || procSignal) {
        const cancelCode =
          cancellation || (procSignal === "SIGINT" ? 130 : 143);
        throw new HostError(
          "Execution cancelled.",
          cancelCode,
          "CANCELLED",
          "execution",
        );
      }
      if (code !== 0) {
        throw new HostError(
          `App exited with code ${code}.`,
          code ?? 1,
          "APP_EXIT",
          "execution",
        );
      }
      phase = "commit";
      const outputCid = await output.finalize();
      record.outputCid = outputCid;
      record.status = "succeeded";
      exitCode = 0;
    } catch (error) {
      const failure =
        error instanceof HostError
          ? error
          : new HostError(message(error), 1, "EXECUTION_FAILED", phase);
      record.status =
        cancellation || failure.code === "CANCELLED" ? "cancelled" : "failed";
      record.error = {
        phase: failure.phase === "state" ? phase : failure.phase,
        code: failure.code,
        message: message(failure),
      };
      exitCode =
        cancellation ||
        (record.appExitCode && record.appExitCode !== 0
          ? record.appExitCode
          : failure.exitCode);
      diagnostic(`Error: ${message(failure)}`);
    } finally {
      await this.finalizeRunCleanup(session, diagnostic);
    }

    await this.ctx.sessionRegistry.reconcileCliRun(record, {
      signal: procSignal,
      cancelled: cancellation !== 0,
    });
    return { exitCode, record };
  }

  async handleRunCancel(
    runId: string,
    body: Record<string, unknown>,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const code = optionalNumber(body, "exitCode") ?? 130;
    const reason = optionalString(body, "reason") ?? "Execution cancelled.";
    return this.cancelRunSession(runId, code, reason, diagnostic);
  }

  async cancelRunSession(
    runId: string,
    cancelCode: number,
    reason: string,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<{ exitCode: number; record: RunRecord }> {
    const session = this.ctx.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    session.finished = true;
    const embedCleanup = this.ctx.sessionRegistry.endEmbedScope(session.id);
    const error = new HostError(reason, cancelCode, "CANCELLED", "execution");
    session.controller.abort(error);
    session.record.status = "cancelled";
    session.record.error = {
      phase: "execution",
      code: "CANCELLED",
      message: reason,
    };
    diagnostic?.(`Error: ${reason}`);
    await embedCleanup;
    await this.finalizeRunCleanup(session, diagnostic);
    await this.ctx.sessionRegistry.reconcileCliRun(session.record);
    return { exitCode: cancelCode, record: session.record };
  }

  async finalizeRunCleanup(
    session: ActiveRunSession,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<void> {
    const { record, owner, handler } = session;
    session.phase = "finalizing";
    const tTotal = beginShutdownSpan();
    await this.ctx.sessionRegistry.embedManager.drainSaves(session.id);
    endShutdownSpan(tTotal, {
      sessionId: session.id,
      runId: session.id,
      operation: "finalizeRunCleanup",
      phase: "drain_saves",
      ok: true,
    });
    try {
      const tClose = beginShutdownSpan();
      if (session.channels) {
        for (const channel of session.channels.values()) {
          channel.closeFromRemote("Run ended.");
        }
        session.channels.clear();
      }
      if (session.contextServer) {
        try {
          await session.contextServer.close();
        } catch {
          // Best-effort close.
        }
      }
      try {
        await handler.close();
      } catch {
        // Best-effort close.
      }
      try {
        if (session.entryCreated) await unlink(session.entryPath);
        if (session.directoryCreated) await rmdir(session.directory);
      } catch (cause) {
        diagnostic?.(`Error: cleanup failed: ${message(cause)}`);
      }
      endShutdownSpan(tClose, {
        sessionId: session.id,
        runId: session.id,
        operation: "finalizeRunCleanup",
        phase: "close_and_unlink",
        ok: true,
      });
      record.endedAt = new Date().toISOString();
      let mountedPath: string | null = null;
      let mountWarning: string | null = null;
      if (record.outputCid && session.history && session.retain) {
        const mountPath = runOutputPath(session.id, record.startedAt);
        const tMountQueue = beginShutdownSpan();
        try {
          await this.ctx.mutex.run(LOCAL_SWARM_MUTEX_KEY, async () => {
            endShutdownSpan(tMountQueue, {
              sessionId: session.id,
              runId: session.id,
              operation: "finalizeRunCleanup",
              phase: "mount_mutex_wait",
              ok: true,
            });
            const tMountExec = beginShutdownSpan();
            const ctx = await this.ctx.createSwarmContext(() => {}, {
              includeSecrets: false,
            });
            try {
              await setSwarmFsPath(
                ctx,
                LOCAL_SWARM_URL,
                mountPath,
                record.outputCid!,
                { replace: true },
              );
            } finally {
              await this.ctx.finishSwarmContext(ctx);
            }
            endShutdownSpan(tMountExec, {
              sessionId: session.id,
              runId: session.id,
              operation: "finalizeRunCleanup",
              phase: "mount_fs_set",
              ok: true,
            });
          });
          mountedPath = mountPath;
          record.outputPath = mountPath;
        } catch (cause) {
          record.outputPath = null;
          mountWarning = `Warning: failed to mount output at ipab://local/${mountPath}: ${message(cause)}`;
        }
      } else {
        record.outputPath = null;
      }
      if (session.history) {
        const tHistory = beginShutdownSpan();
        try {
          const store = await this.ctx.getStore();
          await saveHistory(this.ctx.state, store, record, false);
          endShutdownSpan(tHistory, {
            sessionId: session.id,
            runId: session.id,
            operation: "finalizeRunCleanup",
            phase: "save_history",
            ok: true,
          });
        } catch (cause) {
          session.historyWriteError = message(cause);
          throw cause;
        }
      } else if (record.outputCid && session.retain && !mountedPath) {
        diagnostic?.(
          "History is disabled: output has no history-owned retention and may be reclaimed by its backend.",
        );
      }
      const tRelease = beginShutdownSpan();
      await owner.release();
      endShutdownSpan(tRelease, {
        sessionId: session.id,
        runId: session.id,
        operation: "finalizeRunCleanup",
        phase: "owner_release",
        ok: true,
      });
      if (session.history) {
        this.ctx.state.transaction(() => {
          if (
            this.ctx.state.db
              .prepare("SELECT id FROM runs WHERE id=?")
              .get(session.id)
          ) {
            const current = this.ctx.state.run(session.id);
            if (current.retention.state === "releasing") {
              record.retention = current.retention;
            }
            this.ctx.state.saveRun(record);
          }
        });
        diagnostic?.(`Execution: ${session.id}`);
      }
      if (record.outputCid) {
        diagnostic?.(`Output: ${record.outputCid}`);
        if (mountedPath) {
          diagnostic?.(`Mounted: ipab://local/${mountedPath}`);
        } else if (mountWarning) {
          diagnostic?.(mountWarning);
        }
      }
    } finally {
      this.ctx.activeRuns.delete(session.id);
      this.ctx.previewThumbnailRegistry.revokeScope(session.id);
      this.ctx.sessionRegistry.staticContentRegistry.revokeSession(session.id);
      endShutdownSpan(tTotal, {
        sessionId: session.id,
        runId: session.id,
        operation: "finalizeRunCleanup",
        phase: "total",
        ok: true,
      });
    }
  }

  handleRunsList(body: Record<string, unknown>): unknown {
    const filterOptions: Record<string, string | boolean> = {};
    const app = optionalString(body, "app");
    const status = optionalString(body, "status");
    const since = optionalString(body, "since");
    const until = optionalString(body, "until");
    if (app !== undefined) filterOptions.app = app;
    if (status !== undefined) filterOptions.status = status;
    if (since !== undefined) filterOptions.since = since;
    if (until !== undefined) filterOptions.until = until;

    const filter = filters(this.ctx.state, filterOptions);
    const limit =
      optionalNumber(body, "limit") ??
      Number(this.ctx.configValue("history.limit"));
    const rawBefore = optionalString(body, "before");
    const before =
      rawBefore !== undefined
        ? this.ctx.state.resolveRunId(rawBefore)
        : undefined;
    const page = listHistory(this.ctx.state, filter, limit, before);
    const pinNames: Record<string, string> = {};
    return {
      ...page,
      shortNextBefore: page.nextBefore
        ? this.ctx.state.shortRunId(page.nextBefore)
        : null,
      pinNames,
    };
  }

  async handleRunsRemove(
    body: Record<string, unknown>,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const explicitIds = optionalStringArray(body, "ids");
    let ids: string[];
    if (explicitIds && explicitIds.length > 0) {
      ids = [
        ...new Set(explicitIds.map((id) => this.ctx.state.resolveRunId(id))),
      ];
    } else {
      const filterOptions: Record<string, string | boolean> = {};
      const app = optionalString(body, "app");
      const status = optionalString(body, "status");
      const since = optionalString(body, "since");
      const until = optionalString(body, "until");
      if (app !== undefined) filterOptions.app = app;
      if (status !== undefined) filterOptions.status = status;
      if (since !== undefined) filterOptions.since = since;
      if (until !== undefined) filterOptions.until = until;
      const filter = filters(this.ctx.state, filterOptions);
      ids = selectedIds(this.ctx.state, filter);
    }
    const records = ids.map((id) => this.ctx.state.run(id));
    const deleteOutput = optionalBoolean(body, "deleteOutput") ?? false;
    if (optionalBoolean(body, "dryRun")) {
      const mountablePaths = records
        .map((r) => r.outputPath)
        .filter((p): p is string => typeof p === "string" && p.length > 0);
      return { ids, mountablePaths };
    }
    const store = await this.ctx.getStore();
    const localTombstones: string[] = [];
    let removedResult: Awaited<ReturnType<typeof removeHistory>>;
    try {
      for (const id of ids) {
        if (this.ctx.sessionRegistry.resolveSessionId(id) === null) {
          await this.ctx.acquireDeleteTombstone(id);
          localTombstones.push(id);
        }
      }
      removedResult = await removeHistory(
        this.ctx.state,
        ids,
        storeFactoryFor(store),
        {
          shouldDeleteSessionNotes: (rid) =>
            this.ctx.sessionRegistry.resolveSessionId(rid) === null,
        },
      );
    } finally {
      for (const id of localTombstones) {
        await this.ctx.releaseDeleteTombstone(id);
      }
    }
    const unmountedPaths: string[] = [];
    const skippedMountPaths: Array<{
      path: string;
      reason: "missing" | "modified";
    }> = [];

    if (deleteOutput) {
      const removedSet = new Set(removedResult.removed);
      const candidates = records.filter(
        (r): r is RunRecord & { outputPath: string; outputCid: string } =>
          removedSet.has(r.id) &&
          typeof r.outputPath === "string" &&
          r.outputPath.length > 0 &&
          typeof r.outputCid === "string" &&
          r.outputCid.length > 0,
      );
      if (candidates.length > 0) {
        const committed = await this.ctx.mutex.run(
          LOCAL_SWARM_MUTEX_KEY,
          async () => {
            const ctx = await this.ctx.createSwarmContext(
              (text) => {
                diagnostic?.(text);
              },
              { includeSecrets: false },
            );
            try {
              return await commitSwarmPaths<{
                unmounted: string[];
                skipped: Array<{
                  path: string;
                  reason: "missing" | "modified";
                }>;
              }>(ctx, LOCAL_SWARM_URL, {
                refreshAfterCommit: true,
                plan: async (planCtx) => {
                  const ops: UnixfsMutation[] = [];
                  const plannedUnmounted: string[] = [];
                  const plannedSkipped: Array<{
                    path: string;
                    reason: "missing" | "modified";
                  }> = [];
                  for (const rec of candidates) {
                    const bound = await planCtx.resolve(rec.outputPath);
                    if (!bound) {
                      plannedSkipped.push({
                        path: rec.outputPath,
                        reason: "missing",
                      });
                      continue;
                    }
                    const expectedCid = CID.parse(rec.outputCid)
                      .toV1()
                      .toString();
                    if (bound.toV1().toString() !== expectedCid) {
                      plannedSkipped.push({
                        path: rec.outputPath,
                        reason: "modified",
                      });
                      continue;
                    }
                    ops.push({ op: "delete", path: rec.outputPath });
                    plannedUnmounted.push(rec.outputPath);
                  }
                  if (ops.length === 0) {
                    return {
                      kind: "noop",
                      result: { unmounted: [], skipped: plannedSkipped },
                    };
                  }
                  return {
                    kind: "commit",
                    operations: ops,
                    recursiveRoots: [],
                    result: {
                      unmounted: plannedUnmounted,
                      skipped: plannedSkipped,
                    },
                  };
                },
              });
            } finally {
              await this.ctx.finishSwarmContext(ctx);
            }
          },
        );
        unmountedPaths.push(...committed.result.unmounted);
        skippedMountPaths.push(...committed.result.skipped);
        for (const skipped of committed.result.skipped) {
          if (skipped.reason === "modified") {
            diagnostic?.(
              `Warning: skipped unmounting ipab://local/${skipped.path} because it was modified (points to a different CID).`,
            );
          }
        }
      }
    }

    return {
      ...removedResult,
      unmountedPaths,
      skippedMountPaths,
    };
  }

  resolveMcpSwarmRef(explicit?: string): string {
    return explicit?.trim() || LOCAL_SWARM_ALIAS;
  }

  async resolveMcpSwarmUrl(explicit?: string): Promise<string> {
    const target = await this.ctx.resolveTargetSwarm(
      this.resolveMcpSwarmRef(explicit),
    );
    return target.url;
  }

  defaultSwarmForMcpTarget(
    target: string | undefined,
    swarm: string | undefined,
    allowTrailingSlash: boolean,
  ): string | undefined {
    if (swarm !== undefined) return undefined;
    if (target === undefined) return LOCAL_SWARM_ALIAS;
    const parsed = parseFsReadTarget(target, {
      allowRoot: true,
      allowTrailingSlash,
      allowEmpty: true,
    });
    if (parsed.mode === "swarm" && parsed.swarm === undefined) {
      return LOCAL_SWARM_ALIAS;
    }
    return undefined;
  }

  async parseTargetUriOrPath(
    target?: string,
    swarm?: string,
    path?: string,
    options: { readonly defaultToLocal?: boolean } = {},
  ): Promise<{
    readonly swarmRef: string;
    readonly swarmUrl: string;
    readonly path: string;
    readonly targetLabel: string;
  }> {
    const resolveRef = async (explicit?: string) => {
      const ref =
        explicit && explicit.trim().length > 0
          ? explicit.trim()
          : options.defaultToLocal
            ? LOCAL_SWARM_ALIAS
            : undefined;
      if (!ref) {
        syntax(
          "Explicit swarm parameter is required; daemon has no implicit current swarm.",
        );
      }
      const resolved = await this.ctx.resolveTargetSwarm(ref);
      return { ref, url: resolved.url };
    };

    if (target) {
      const named = parseNameReference(target);
      if (named) {
        const { ref, url } = await resolveRef(named.swarm ?? swarm);
        const normalized = normalizeSwarmFsPath(named.name, {
          allowRoot: true,
        });
        return {
          swarmRef: ref,
          swarmUrl: url,
          path: normalized.path || "/",
          targetLabel: target,
        };
      }
      const { ref, url } = await resolveRef(swarm);
      const normalized = normalizeSwarmFsPath(target, { allowRoot: true });
      return {
        swarmRef: ref,
        swarmUrl: url,
        path: normalized.path || "/",
        targetLabel: target,
      };
    }
    const { ref, url } = await resolveRef(swarm);
    const normalized = normalizeSwarmFsPath(path ?? "/", { allowRoot: true });
    return {
      swarmRef: ref,
      swarmUrl: url,
      path: normalized.path || "/",
      targetLabel: `ipab://${ref}/${normalized.path}`,
    };
  }

  private async adaptOpenDocumentInput(params: {
    readonly target: string;
    readonly swarm?: string;
    readonly swarmExplicit: boolean;
  }): Promise<
    | {
        readonly kind: "local";
        readonly localInput: LocalBundleInput;
        readonly effectiveTarget: string;
      }
    | {
        readonly kind: "named";
        readonly effectiveTarget: string;
        readonly named: { readonly swarm?: string; readonly name: string };
      }
    | {
        readonly kind: "cid";
        readonly effectiveTarget: string;
        readonly cid: string;
      }
    | {
        readonly kind: "builtin";
        readonly effectiveTarget: string;
        readonly uri: string;
      }
  > {
    const classified = classifyOpenDocumentTarget(params.target, {
      swarmExplicit: params.swarmExplicit,
    });
    switch (classified.kind) {
      case "swarm-uri":
        return {
          kind: "named",
          effectiveTarget: formatSwarmOpenUri(
            classified.swarm ?? "",
            classified.path,
          ),
          named: {
            ...(classified.swarm !== undefined
              ? { swarm: classified.swarm }
              : {}),
            name: classified.path,
          },
        };
      case "swarm-relative": {
        if (!params.swarm) {
          syntax(
            "Explicit swarm parameter is required when opening a Swarm path without an embedded swarm.",
          );
        }
        return {
          kind: "named",
          effectiveTarget: formatSwarmOpenUri("", classified.path),
          named: { name: classified.path },
        };
      }
      case "cid":
        return {
          kind: "cid",
          effectiveTarget: classified.cid,
          cid: classified.cid,
        };
      case "builtin":
        return {
          kind: "builtin",
          effectiveTarget: classified.uri,
          uri: classified.uri,
        };
      case "explicit-local-path":
      case "relative-local-path": {
        const localInput = await resolveLocalBundleInput(classified.raw);
        if (!localInput) {
          throw new HostError(
            `Local bundle input does not exist: ${classified.raw}.`,
          );
        }
        return {
          kind: "local",
          localInput,
          effectiveTarget: localInput.path,
        };
      }
      case "ambiguous-root-path": {
        let localInput: LocalBundleInput | undefined;
        if (params.swarmExplicit && params.swarm) {
          try {
            localInput = await resolveLocalBundleInput(classified.raw);
          } catch (cause) {
            if (
              !(cause instanceof HostError) ||
              !cause.message.startsWith("Local bundle input does not exist:")
            ) {
              throw cause;
            }
            localInput = undefined;
          }
        } else {
          localInput = await resolveLocalBundleInput(classified.raw);
        }
        if (localInput) {
          return {
            kind: "local",
            localInput,
            effectiveTarget: localInput.path,
          };
        }
        const normalized = normalizeSwarmFsPath(classified.raw, {
          allowRoot: true,
          allowTrailingSlash: false,
        });
        return {
          kind: "named",
          effectiveTarget: formatSwarmOpenUri("", normalized.path),
          named: { name: normalized.path },
        };
      }
    }
  }

  private async resolveOpenSwarmSelection(params: {
    readonly adapted:
      | {
          readonly kind: "local";
          readonly localInput: LocalBundleInput;
          readonly effectiveTarget: string;
        }
      | {
          readonly kind: "named";
          readonly effectiveTarget: string;
          readonly named: { readonly swarm?: string; readonly name: string };
        }
      | {
          readonly kind: "cid";
          readonly effectiveTarget: string;
          readonly cid: string;
        }
      | {
          readonly kind: "builtin";
          readonly effectiveTarget: string;
          readonly uri: string;
        };
    readonly swarm?: string;
    readonly swarmExplicit: boolean;
  }): Promise<{
    readonly resolvedSwarmTarget:
      Awaited<ReturnType<DaemonRunsHost["resolveTargetSwarm"]>> | undefined;
    readonly fallbackSwarmUrl: string | undefined;
    readonly openTargetSwarmRef: string | undefined;
  }> {
    const namedSwarm =
      params.adapted.kind === "named" ? params.adapted.named.swarm : undefined;
    const explicitSwarmTarget = params.swarm
      ? await this.ctx.resolveTargetSwarm(params.swarm)
      : undefined;
    const resolvedSwarmTarget = namedSwarm
      ? await this.ctx.resolveTargetSwarm(namedSwarm)
      : explicitSwarmTarget;
    const fallbackSwarmUrl =
      explicitSwarmTarget && explicitSwarmTarget.kind !== "hub"
        ? explicitSwarmTarget.url
        : undefined;
    return {
      resolvedSwarmTarget,
      fallbackSwarmUrl,
      openTargetSwarmRef: namedSwarm,
    };
  }

  private async buildNamedOpenTarget(params: {
    readonly swarmCtx: SwarmContext;
    readonly openSwarmTarget: Awaited<
      ReturnType<DaemonRunsHost["resolveTargetSwarm"]>
    >;
    readonly namedPath: string;
    readonly resolvedOuterTargetCid: string | undefined;
    readonly canonicalBundleCid: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly canonicalSwarmUrl: string;
    readonly canonicalPath: string;
    readonly uri: string;
    readonly openTarget: PreparedOpenTarget;
  }> {
    const canonicalSwarmUrl = params.openSwarmTarget.url;
    const normalizedFs = normalizeSwarmFsPath(params.namedPath, {
      allowRoot: true,
    });
    const canonicalPath = normalizedFs.isRoot ? "/" : `/${normalizedFs.path}`;
    const swarmAlias =
      params.openSwarmTarget.kind === "hub"
        ? params.openSwarmTarget.entry.alias
        : isLocalSwarm(canonicalSwarmUrl)
          ? LOCAL_SWARM_ALIAS
          : (this.ctx.state
              .allSwarms()
              .find((entry) => entry.cid === canonicalSwarmUrl)?.alias ??
            canonicalSwarmUrl);
    const uri = formatSwarmOpenUri(swarmAlias, normalizedFs.path);
    let writable = false;
    if (!normalizedFs.isRoot) {
      if (params.openSwarmTarget.kind === "hub") {
        try {
          const stat = await this.ctx.hubManager.fsStat(
            params.openSwarmTarget.entry.alias,
            { path: normalizedFs.path, signal: params.signal },
          );
          writable =
            (stat.kind === "file" || stat.isBundle === true) &&
            !normalizedFs.path.startsWith(".");
        } catch {
          writable = false;
        }
      } else {
        try {
          const stat = await statSwarmFsPath(
            params.swarmCtx,
            canonicalSwarmUrl,
            normalizedFs.path,
            { mode: "local-first" },
          );
          writable = !stat.readOnly && !stat.virtual;
        } catch {
          writable = false;
        }
      }
    }
    const initialTargetCid =
      params.resolvedOuterTargetCid ?? params.canonicalBundleCid;
    return {
      canonicalSwarmUrl,
      canonicalPath,
      uri,
      openTarget: {
        uri,
        swarmUrl: canonicalSwarmUrl,
        path: normalizedFs.path,
        writable,
        initialCid: initialTargetCid,
      },
    };
  }

  async resolveOpenTargetForReuse(params: {
    readonly target: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly appCid?: string;
    readonly appLocalFallbackPath?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ResolvedOpenTarget> {
    const noopDiagnostic = (text: string) => {
      this.ctx.diagnostic?.(text);
    };
    const controller = new AbortController();
    const signal = params.signal
      ? AbortSignal.any([controller.signal, params.signal])
      : controller.signal;
    signal.throwIfAborted();
    const store = await this.ctx.getStore();
    const probeId = randomUUID();
    const probeSession = `ipab-probe:${this.ctx.state.identity}:${probeId}`;
    const owner = await Ownership.create(
      this.ctx.state,
      store,
      `probe:${probeId}`,
      probeSession,
    );
    const swarmCtx = await this.ctx.createSwarmContext(noopDiagnostic, {
      forceRefresh: params.refresh,
    });

    try {
      const effectiveSwarmExplicit =
        params.swarmExplicit ?? params.swarm !== undefined;
      const adapted = await this.adaptOpenDocumentInput({
        target: params.target,
        ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
        swarmExplicit: effectiveSwarmExplicit,
      });
      const { resolvedSwarmTarget, fallbackSwarmUrl } =
        await this.resolveOpenSwarmSelection({
          adapted,
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          swarmExplicit: effectiveSwarmExplicit,
        });
      const raw = params.raw ?? false;
      let appCid = params.appCid;
      const explicitAppOverride = Boolean(appCid);
      const registrySwarm =
        resolvedSwarmTarget?.url ??
        this.ctx.state.resolveSwarm(LOCAL_SWARM_ALIAS);

      let resolvedTargetCid: string;
      let resolvedOuterTargetCid: string | undefined;
      if (adapted.kind === "local") {
        resolvedTargetCid = await snapshotLocalBundle(
          adapted.localInput,
          owner,
          probeSession,
          { signal, diagnostic: noopDiagnostic },
        );
      } else if (
        resolvedSwarmTarget?.kind === "hub" &&
        adapted.kind !== "builtin"
      ) {
        if (adapted.kind === "named") {
          const resolved = await this.ctx.hubManager.resolvePath(
            resolvedSwarmTarget.entry.alias,
            adapted.named.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              signal,
            },
          );
          const unwrapped = await this.resolveHubOpenCid(
            resolvedSwarmTarget.entry,
            resolved.cid,
            store,
            raw,
            signal,
          );
          resolvedOuterTargetCid = unwrapped.targetCid;
          resolvedTargetCid = unwrapped.cid;
        } else {
          await this.ctx.hubManager.bridgeCidToStore(
            resolvedSwarmTarget.entry,
            adapted.cid,
            store,
            { signal },
          );
          resolvedTargetCid = adapted.cid;
        }
      } else {
        const resolved = await resolveReference(
          swarmCtx,
          adapted.effectiveTarget,
          fallbackSwarmUrl,
          (localRef) => this.ctx.state.resolve(localRef),
          raw,
          "local-first",
        );
        resolvedOuterTargetCid = CID.parse(resolved.targetCid)
          .toV1()
          .toString();
        resolvedTargetCid = resolved.cid;
      }

      const content = await validatedBundle(
        resolvedTargetCid,
        swarmCtx.store,
        owner,
      );
      const inputSchema: string = content.schemaKey;

      if (!appCid) {
        let association: Association | undefined;
        if (resolvedSwarmTarget?.kind === "hub") {
          association = await this.ctx.hubManager.resolveBinding(
            resolvedSwarmTarget.entry.alias,
            inputSchema,
            { signal },
          );
          if (association) {
            await this.ctx.hubManager.bridgeCidToStore(
              resolvedSwarmTarget.entry,
              association.appCid,
              swarmCtx.store,
              { signal },
            );
          } else {
            association = await swarmAssociation(
              swarmCtx,
              LOCAL_SWARM_URL,
              inputSchema,
              "local-first",
            );
          }
        } else {
          association = await swarmAssociation(
            swarmCtx,
            registrySwarm,
            inputSchema,
            "local-first",
          );
        }
        if (!association) {
          throw new HostError(
            `No App registered for Schema ${inputSchema} in Swarm ${registrySwarm}. Use ipab register set ${inputSchema} APP_CID --swarm ${registrySwarm} or ipab exec.`,
            1,
            "NO_ASSOCIATION",
            "validation",
          );
        }
        if (association.argv.length !== 1 || association.argv[0] !== "%") {
          throw new HostError(
            "Custom per-association argv is unsupported; adapt the App to accept only the content CID or use ipab exec APP_CID ARGS.",
          );
        }
        appCid = association.appCid;
      }

      if (explicitAppOverride) {
        const effectiveAppSwarm = effectiveSwarmExplicit
          ? params.swarm
          : ((adapted.kind === "named" ? adapted.named.swarm : undefined) ??
            params.swarm);
        const resolvedApp = await this.ctx.resolveAppReference({
          app: appCid,
          ...(effectiveAppSwarm !== undefined
            ? { swarm: effectiveAppSwarm }
            : {}),
          swarmExplicit: effectiveSwarmExplicit,
          allowLocalSwarmFallback: true,
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          raw,
          signal,
          diagnostic: noopDiagnostic,
          context: swarmCtx,
          store,
          owner,
          snapshotSession: probeSession,
        });
        if (!resolvedApp.cid) {
          throw new HostError(
            `Unable to resolve App reference "${appCid}".`,
            1,
            "NOT_FOUND",
            "validation",
          );
        }
        appCid = resolvedApp.cid;
      } else {
        appCid = exactCid(appCid);
      }

      const canonicalBundleCid = CID.parse(resolvedTargetCid).toV1().toString();

      if (adapted.kind === "local") {
        const canonicalAbs = canonicalLocalPath(adapted.localInput.path);
        return {
          reuseKey: `local:${canonicalAbs}::snapshot:${canonicalBundleCid}::app:${appCid}`,
          kind: "local",
          targetLabel: params.target,
          normalizedTarget: adapted.localInput.path,
          bundleCid: canonicalBundleCid,
          appCid,
          inputSchema,
          swarmUrl: null,
          openTarget: null,
        };
      }

      if (adapted.kind === "named") {
        const openSwarmTarget =
          resolvedSwarmTarget ??
          (await this.ctx.resolveTargetSwarm(
            adapted.named.swarm ?? params.swarm ?? LOCAL_SWARM_ALIAS,
          ));
        const built = await this.buildNamedOpenTarget({
          swarmCtx,
          openSwarmTarget,
          namedPath: adapted.named.name,
          resolvedOuterTargetCid,
          canonicalBundleCid,
          signal,
        });
        return {
          reuseKey: `uri:${built.canonicalSwarmUrl}:${built.canonicalPath}::app:${appCid}`,
          kind: "uri",
          targetLabel: built.uri,
          normalizedTarget: adapted.effectiveTarget,
          bundleCid: canonicalBundleCid,
          appCid,
          inputSchema,
          swarmUrl: built.canonicalSwarmUrl,
          openTarget: built.openTarget,
        };
      }

      return {
        reuseKey: `cid:${canonicalBundleCid}::app:${appCid}`,
        kind: "cid",
        targetLabel: canonicalBundleCid,
        normalizedTarget: adapted.effectiveTarget,
        bundleCid: canonicalBundleCid,
        appCid,
        inputSchema,
        swarmUrl: null,
        openTarget: null,
      };
    } finally {
      await this.ctx.finishSwarmContext(swarmCtx);
      await owner.release().catch(() => {});
    }
  }

  async resolveHubOpenCid(
    entry: HubSwarmEntry,
    outerCid: string,
    store: IpfsStore,
    raw: boolean,
    signal?: AbortSignal,
  ): Promise<{ readonly targetCid: string; readonly cid: string }> {
    void raw;
    const canonicalOuter = CID.parse(outerCid).toV1().toString();
    await this.ctx.hubManager.bridgeCidToStore(entry, canonicalOuter, store, {
      ...(signal ? { signal } : {}),
    });
    return { targetCid: canonicalOuter, cid: canonicalOuter };
  }

  async resolveAppAssetsBundleFromStore(
    appCid: string,
    assetRoot?: string,
  ): Promise<ResolvedAppAssetsBundle | null> {
    let canonicalAppCid: string;
    try {
      canonicalAppCid = CID.parse(appCid).toV1().toString();
    } catch {
      return null;
    }
    const normalizedRoot = normalizeAssetRootPath(
      assetRoot ?? DEFAULT_APP_ASSET_ROOT,
    );
    if (!normalizedRoot) {
      return null;
    }
    const store = await this.ctx.getStore();
    let mcpDir: Awaited<ReturnType<IpfsStore["read"]>>;
    try {
      mcpDir = await store.read(`${canonicalAppCid}/${normalizedRoot}`);
    } catch {
      return null;
    }
    if (mcpDir.type !== "directory") {
      return null;
    }
    const assetsBundleCid = mcpDir.cid.toV1().toString();
    const htmlEntries: string[] = [];
    const maxDepth = 16;
    const maxEntries = 4096;
    let visitedEntries = 0;

    const walk = async (
      dirNode: Extract<
        Awaited<ReturnType<IpfsStore["read"]>>,
        { type: "directory" }
      >,
      prefix: string,
      depth: number,
    ): Promise<void> => {
      if (depth > maxDepth) return;
      for await (const entry of dirNode.entries()) {
        if (++visitedEntries > maxEntries) return;
        if (
          !entry.name ||
          entry.name === "." ||
          entry.name === ".." ||
          entry.name.includes("/") ||
          entry.name.includes("\\")
        ) {
          continue;
        }
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        let child: Awaited<ReturnType<IpfsStore["read"]>>;
        try {
          child = await store.read(entry.cid);
        } catch {
          continue;
        }
        if (child.type === "directory") {
          await walk(child, relPath, depth + 1);
        } else if (entry.name.toLowerCase().endsWith(".html")) {
          htmlEntries.push(relPath);
        }
      }
    };

    await walk(mcpDir, "", 0);
    htmlEntries.sort();
    return { assetsBundleCid, htmlEntries };
  }

  async readAssetBundleFileFromStore(
    assetsBundleCid: string,
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<ReadAssetBundleFileResult> {
    let canonicalCid: string;
    try {
      canonicalCid = CID.parse(assetsBundleCid).toV1().toString();
    } catch {
      return { kind: "not-found" };
    }
    const normalizedPath = normalizeRelativeAssetPath(relativePath);
    if (!normalizedPath) {
      return { kind: "not-found" };
    }
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_STATIC_ASSET_BYTES;
    const readOptions = options?.signal ? { signal: options.signal } : {};
    options?.signal?.throwIfAborted();
    const store = await this.ctx.getStore();
    let node: Awaited<ReturnType<IpfsStore["read"]>>;
    try {
      node = await store.read(`${canonicalCid}/${normalizedPath}`, readOptions);
    } catch (cause) {
      if (options?.signal?.aborted) {
        throw cause;
      }
      return { kind: "not-found" };
    }
    if (node.type === "directory") {
      return { kind: "directory" };
    }
    if ("size" in node && typeof node.size === "bigint") {
      if (
        node.size > BigInt(maxBytes) ||
        node.size > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return { kind: "too-large", maxBytes };
      }
      return {
        kind: "stream",
        size: Number(node.size),
        openStream: (streamOptions) =>
          node.content({
            ...(streamOptions?.offset !== undefined
              ? { offset: streamOptions.offset }
              : {}),
            ...(streamOptions?.length !== undefined
              ? { length: streamOptions.length }
              : {}),
            ...(streamOptions?.signal
              ? { signal: streamOptions.signal }
              : options?.signal
                ? { signal: options.signal }
                : {}),
          }),
      };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of node.content(readOptions)) {
      options?.signal?.throwIfAborted();
      total += chunk.byteLength;
      if (total > maxBytes) {
        return { kind: "too-large", maxBytes };
      }
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "file", bytes };
  }

  createSessionRunHost(): SessionRunHost {
    const noopDiagnostic = (text: string) => {
      this.ctx.diagnostic?.(text);
    };
    return {
      resolveExecAppReference: (params) =>
        this.ctx.resolveExecAppReference(params),
      readExecAppSessionPolicy: async (appCid) => {
        const store = await this.ctx.getStore();
        const bundle = await openBundle(CID.parse(appCid), {
          resolveCid: (key, options) =>
            store.block.get(key.toString(), options),
        });
        return readAppSessionDeclaration(bundle);
      },
      resolveAppAssetsBundle: (appCid, assetRoot) =>
        this.resolveAppAssetsBundleFromStore(appCid, assetRoot),
      readAssetBundleFile: (assetsBundleCid, relativePath, options) =>
        this.readAssetBundleFileFromStore(
          assetsBundleCid,
          relativePath,
          options,
        ),
      readStaticContentNode: async (path, options) => {
        const store = await this.ctx.getStore();
        const readOpts = options?.signal ? { signal: options.signal } : {};
        try {
          return await store.read(path, readOpts);
        } catch (cause) {
          if (options?.signal?.aborted) {
            throw cause;
          }
          const runId = options?.runId;
          const active = runId ? this.ctx.activeRuns.get(runId) : undefined;
          const rootCid = path.split("/")[0];
          if (
            active &&
            !active.finished &&
            active.handler.ensureCidAvailable &&
            rootCid &&
            tryParseCid(rootCid)
          ) {
            const bridgeSignal = options?.signal
              ? AbortSignal.any([options.signal, active.controller.signal])
              : active.controller.signal;
            try {
              await active.handler.ensureCidAvailable(rootCid, bridgeSignal);
              return await store.read(path, readOpts);
            } catch (retryCause) {
              if (options?.signal?.aborted) {
                throw retryCause;
              }
            }
          }
          return null;
        }
      },
      retainStaticContentCid: async (runId, cid, signal) => {
        const active = this.ctx.activeRuns.get(runId);
        if (!active || active.finished) return;
        const bridgeSignal = signal
          ? AbortSignal.any([signal, active.controller.signal])
          : active.controller.signal;
        try {
          await active.owner.retain([cid], signal);
        } catch (cause) {
          signal?.throwIfAborted();
          if (!active.handler.ensureCidAvailable) throw cause;
          await active.handler.ensureCidAvailable(cid, bridgeSignal, {
            force: true,
          });
          await active.owner.retain([cid], signal);
        }
      },
      resolveOpenTarget: (params) => this.resolveOpenTargetForReuse(params),
      prepareRun: async (params) => {
        const controller = new AbortController();
        const signal = params.signal
          ? AbortSignal.any([controller.signal, params.signal])
          : controller.signal;
        signal.throwIfAborted();
        const body: Record<string, unknown> = {
          origin: params.origin,
          ...(params.target !== undefined ? { target: params.target } : {}),
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(params.appCid !== undefined ? { appCid: params.appCid } : {}),
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.argv !== undefined ? { argv: [...params.argv] } : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          ...(params.history !== undefined ? { history: params.history } : {}),
          ...(params.retain !== undefined ? { retain: params.retain } : {}),
        };
        return (await this.handleRunPrepare(
          body,
          signal,
          noopDiagnostic,
          params.preResolved,
          true,
        )) as PreparedRun;
      },
      runIpc: async (runId, operation, args, signal) => {
        const res = (await this.handleRunIpc(
          runId,
          { operation, args: encodeIpcValue(args) },
          signal,
        )) as { result: unknown };
        return decodeIpcValue(res.result);
      },
      attachContextServer: (runId, child, options) => {
        const session = this.ctx.activeRuns.get(runId);
        if (!session || session.finished) {
          throw new HostError(
            `Active run "${runId}" not found.`,
            1,
            "NOT_FOUND",
            "execution",
          );
        }
        if (session.contextServer) {
          throw new HostError(
            `ContextServer is already attached to run "${runId}".`,
            1,
            "ALREADY_ATTACHED",
            "execution",
          );
        }
        if (session.phase === "prepared") {
          session.phase = "running";
        }
        session.pid = child.pid ?? null;
        const h = session.handler;
        const server = new ContextServer({
          child,
          store: h.store,
          owner: h.owner,
          output: h.output,
          appCid: h.appCid,
          sessionId: options.sessionId,
          fatal: options.fatal,
          ...(h.resolveBundleReference !== undefined
            ? { resolveBundleReference: h.resolveBundleReference }
            : {}),
          ...(h.ensureCidAvailable !== undefined
            ? { ensureCidAvailable: h.ensureCidAvailable }
            : {}),
          ...(h.supportedTypes !== undefined
            ? { supportedTypes: h.supportedTypes }
            : {}),
          ...(h.consoleHandlers !== undefined
            ? { consoleHandlers: h.consoleHandlers }
            : {}),
          ...(h.reportOpenSession !== undefined
            ? { reportOpenSession: h.reportOpenSession }
            : {}),
          ...(h.getOpenTarget !== undefined
            ? { getOpenTarget: h.getOpenTarget }
            : {}),
          ...(h.saveOpenTarget !== undefined
            ? { saveOpenTarget: h.saveOpenTarget }
            : {}),
          ...(h.saveOpenDraft !== undefined
            ? { saveOpenDraft: h.saveOpenDraft }
            : {}),
          ...(h.getOpenDraft !== undefined
            ? { getOpenDraft: h.getOpenDraft }
            : {}),
          ...(h.clearOpenDraft !== undefined
            ? { clearOpenDraft: h.clearOpenDraft }
            : {}),
          ...(h.onDerivedBundle !== undefined
            ? { onDerivedBundle: h.onDerivedBundle }
            : {}),
          ...(options.channels !== undefined
            ? { channels: options.channels }
            : {}),
          ...(options.retentionHandler !== undefined
            ? { retentionHandler: options.retentionHandler }
            : {}),
          grantedCapabilities: h.grantedCapabilities,
        });
        session.contextServer = server;
        return server;
      },
      finishRun: async (runId, params) => {
        return (await this.handleRunFinish(
          runId,
          {
            code: params.code,
            signal: params.signal,
            ...(params.fatalError !== undefined
              ? { fatalError: params.fatalError }
              : {}),
            ...(params.cancellation !== undefined
              ? { cancellation: params.cancellation }
              : {}),
            ...(params.logComplete !== undefined
              ? { logComplete: params.logComplete }
              : {}),
          },
          noopDiagnostic,
        )) as { exitCode: number; record: RunRecord };
      },
      cancelRun: async (runId, params) => {
        return (await this.handleRunCancel(
          runId,
          {
            ...(params.exitCode !== undefined
              ? { exitCode: params.exitCode }
              : {}),
            ...(params.reason !== undefined ? { reason: params.reason } : {}),
          },
          noopDiagnostic,
        )) as { exitCode: number; record: RunRecord };
      },
      publishOutput: async (publishTarget, outputCid, swarm, options) => {
        const parsed = await this.parseTargetUriOrPath(
          publishTarget,
          swarm,
          undefined,
          { defaultToLocal: false },
        );
        const controller = new AbortController();
        await this.ctx.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: parsed.swarmUrl,
            path: parsed.path,
            cid: outputCid,
            ...(options?.expectCid !== undefined
              ? { expect: options.expectCid }
              : {}),
          },
          noopDiagnostic,
          controller.signal,
        );
        return { target: parsed.targetLabel, cid: outputCid };
      },
      clearOpenDraftForRun: async (runId) => {
        const draftTarget = this.ctx.runDraftTargets.get(runId);
        if (!draftTarget) return;
        this.ctx.runDraftTargets.delete(runId);
        this.ctx.state.deleteOpenDraft(draftTarget.targetKey);
        try {
          await this.ctx.handleSwarmFsRm(
            {
              kind: "fs",
              swarm: LOCAL_SWARM_ALIAS,
              path: draftTarget.draftPath,
            },
            noopDiagnostic,
          );
        } catch (cause) {
          if (!(
            cause instanceof HostError && cause.code === "PATH_NOT_FOUND"
          )) {
            throw cause;
          }
        }
        this.ctx.sessionRegistry.notifyPendingDraft(runId, null);
      },
    };
  }
}
