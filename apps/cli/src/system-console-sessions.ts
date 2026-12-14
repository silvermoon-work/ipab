import { openBundle } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import type { BuiltinAppEntry } from "./builtins.js";
import { LOCAL_SWARM_URL } from "./config.js";
import { redactSensitiveText } from "./logs.js";
import { inspectBlockMetadata } from "./swarm-fs-core.js";

export const LOCAL_BUNDLE_META_CACHE_MAX_ENTRIES = 256;
export const LOCAL_BUNDLE_META_MISSING_TTL_MS = 60_000;
export const LOCAL_BUNDLE_META_CONCURRENCY = 8;

export interface LocalBundleMeta {
  readonly title: string | null;
  readonly description: string | null;
  readonly schemaCid: string | null;
  readonly available: boolean;
}

export interface LocalBundleMetaResolverOptions {
  readonly builtinApps?: () => readonly BuiltinAppEntry[];
  readonly getLocalBlock?: (
    cid: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<Uint8Array>;
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly missingTtlMs?: number;
  readonly concurrency?: number;
}

interface CacheEntry {
  readonly meta: LocalBundleMeta;
  readonly cachedAtMs: number;
}

const UNAVAILABLE_META: LocalBundleMeta = Object.freeze({
  title: null,
  description: null,
  schemaCid: null,
  available: false,
});

function canonicalizeCid(raw: string): CID | null {
  try {
    return CID.parse(raw.trim()).toV1();
  } catch {
    return null;
  }
}

export class LocalBundleMetaResolver {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly missingTtlMs: number;
  private readonly concurrency: number;

  constructor(private readonly options: LocalBundleMetaResolverOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = Math.max(
      1,
      options.maxEntries ?? LOCAL_BUNDLE_META_CACHE_MAX_ENTRIES,
    );
    this.missingTtlMs = Math.max(
      0,
      options.missingTtlMs ?? LOCAL_BUNDLE_META_MISSING_TTL_MS,
    );
    this.concurrency = Math.max(
      1,
      options.concurrency ?? LOCAL_BUNDLE_META_CONCURRENCY,
    );
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }

  private getCached(canonical: string): LocalBundleMeta | null {
    const entry = this.cache.get(canonical);
    if (!entry) return null;
    if (
      !entry.meta.available &&
      this.now() - entry.cachedAtMs >= this.missingTtlMs
    ) {
      this.cache.delete(canonical);
      return null;
    }
    // Refresh LRU recency.
    this.cache.delete(canonical);
    this.cache.set(canonical, entry);
    return entry.meta;
  }

  private setCached(canonical: string, meta: LocalBundleMeta): void {
    this.cache.delete(canonical);
    this.cache.set(canonical, { meta, cachedAtMs: this.now() });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private findBuiltinApp(canonical: string): BuiltinAppEntry | undefined {
    const apps = this.options.builtinApps?.();
    if (!apps) return undefined;
    for (const app of apps) {
      const appCid = canonicalizeCid(app.cid);
      if (appCid && appCid.toString() === canonical) {
        return app;
      }
      if (app.cid === canonical) {
        return app;
      }
    }
    return undefined;
  }

  async resolve(
    rawCid: string,
    signal?: AbortSignal,
  ): Promise<LocalBundleMeta> {
    signal?.throwIfAborted();
    const parsed = canonicalizeCid(rawCid);
    if (!parsed) {
      return UNAVAILABLE_META;
    }
    const canonical = parsed.toString();

    const cached = this.getCached(canonical);
    if (cached) {
      return cached;
    }

    const builtin = this.findBuiltinApp(canonical);
    if (builtin) {
      const meta: LocalBundleMeta = {
        title: builtin.title.trim() || null,
        description: null,
        schemaCid: builtin.schemaCid || null,
        available: true,
      };
      this.setCached(canonical, meta);
      return meta;
    }

    const getLocalBlock = this.options.getLocalBlock;
    if (!getLocalBlock) {
      this.setCached(canonical, UNAVAILABLE_META);
      return UNAVAILABLE_META;
    }

    let rootBytes: Uint8Array;
    try {
      rootBytes = await getLocalBlock(
        canonical,
        signal ? { signal } : undefined,
      );
    } catch {
      signal?.throwIfAborted();
      this.setCached(canonical, UNAVAILABLE_META);
      return UNAVAILABLE_META;
    }

    signal?.throwIfAborted();

    let blockMeta: ReturnType<typeof inspectBlockMetadata>;
    try {
      blockMeta = inspectBlockMetadata(parsed, rootBytes);
    } catch {
      this.setCached(canonical, UNAVAILABLE_META);
      return UNAVAILABLE_META;
    }

    if (blockMeta.kind === "directory" && blockMeta.isBundle) {
      try {
        const bundle = await openBundle(parsed, {
          resolveCid: (targetCid, opts) =>
            getLocalBlock(targetCid.toV1().toString(), opts),
          shallow: true,
          ...(signal ? { signal } : {}),
        });
        const meta: LocalBundleMeta = {
          title: bundle.manifest.title.trim() || null,
          description: bundle.manifest.description.trim() || null,
          schemaCid: bundle.schemaKey || null,
          available: true,
        };
        this.setCached(canonical, meta);
        return meta;
      } catch {
        signal?.throwIfAborted();
        this.setCached(canonical, UNAVAILABLE_META);
        return UNAVAILABLE_META;
      }
    }

    const meta: LocalBundleMeta = {
      title: null,
      description: null,
      schemaCid: null,
      available: true,
    };
    this.setCached(canonical, meta);
    return meta;
  }

  async resolveMany(
    cids: Iterable<string | null | undefined>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, LocalBundleMeta>> {
    signal?.throwIfAborted();
    const rawByCanonical = new Map<string, string[]>();
    const result = new Map<string, LocalBundleMeta>();

    for (const raw of cids) {
      if (typeof raw !== "string" || raw.trim().length === 0) continue;
      if (result.has(raw)) continue;
      const parsed = canonicalizeCid(raw);
      if (!parsed) {
        result.set(raw, UNAVAILABLE_META);
        continue;
      }
      const canonical = parsed.toString();
      const list = rawByCanonical.get(canonical);
      if (list) {
        if (!list.includes(raw)) list.push(raw);
      } else {
        rawByCanonical.set(canonical, [raw]);
      }
    }

    const uniqueCanonicals = [...rawByCanonical.keys()];
    if (uniqueCanonicals.length === 0) {
      return result;
    }

    let nextIndex = 0;
    const workerCount = Math.min(this.concurrency, uniqueCanonicals.length);
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        signal?.throwIfAborted();
        const idx = nextIndex++;
        if (idx >= uniqueCanonicals.length) break;
        const canonical = uniqueCanonicals[idx]!;
        const meta = await this.resolve(canonical, signal);
        const originals = rawByCanonical.get(canonical) ?? [canonical];
        for (const orig of originals) {
          result.set(orig, meta);
        }
      }
    });

    await Promise.all(workers);
    return result;
  }
}

const SENSITIVE_SEPARATE_FLAGS = new Set([
  "--token",
  "--api-key",
  "--apikey",
  "--password",
  "--passwd",
  "--secret",
  "--auth",
  "--authorization",
  "--bearer",
  "--cookie",
  "-p",
  "--passphrase",
  "--private-key",
]);

const LONG_SENSITIVE_ARG_PATTERN =
  /(?:bearer|token|secret|password|passwd|passphrase|cookie|authorization|auth|api[_-]?key|private[_-]?key)/i;

const URL_USERINFO_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g;

const LAUNCH_ARG_BEARER_PATTERN = /\b(Bearer\s+)(?!\[REDACTED\])[^\s,;]+/gi;

const LAUNCH_ARG_SENSITIVE_KV_PATTERN =
  /((?:authorization|auth|bearer|token|secret|password|passwd|passphrase|cookie|api[_-]?key|private[_-]?key|x-ipab-web)\s*[:=]\s*)(?!bearer\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

const AUTH_BEARER_HEADER_PATTERN =
  /((?:authorization|auth)\s*[:=]\s*)(Bearer\s+\[REDACTED\])/gi;

const AUTH_BEARER_PLACEHOLDER = "__IPAB_BEARER_REDACTED_PLACEHOLDER__";

function redactSingleLaunchArg(
  arg: string,
  knownSecrets: readonly string[],
): string {
  if (arg.length > 2048 && LONG_SENSITIVE_ARG_PATTERN.test(arg)) {
    return "[REDACTED_LONG_SENSITIVE_LINE]";
  }

  let output = arg.replace(URL_USERINFO_PATTERN, "$1[REDACTED]@");
  output = output.replace(LAUNCH_ARG_BEARER_PATTERN, "$1[REDACTED]");

  // Protect "Authorization: Bearer [REDACTED]" from having "Bearer" clobbered
  // by redactSensitiveText's generic authorization key-value regex.
  const preservedBearerHeaders: string[] = [];
  output = output.replace(AUTH_BEARER_HEADER_PATTERN, (full) => {
    const idx = preservedBearerHeaders.push(full) - 1;
    return `${AUTH_BEARER_PLACEHOLDER}${idx}__`;
  });

  output = redactSensitiveText(output, knownSecrets);

  if (preservedBearerHeaders.length > 0) {
    output = output.replace(
      new RegExp(`${AUTH_BEARER_PLACEHOLDER}(\\d+)__`, "g"),
      (_m, indexStr: string) => preservedBearerHeaders[Number(indexStr)] ?? "",
    );
  }

  output = output.replace(LAUNCH_ARG_SENSITIVE_KV_PATTERN, "$1[REDACTED]");
  return output;
}

export function redactLaunchArgs(
  argv: readonly string[],
  knownSecrets: readonly string[] = [],
): readonly string[] {
  const result: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (!afterDoubleDash && raw === "--") {
      afterDoubleDash = true;
      result.push("--");
      continue;
    }

    if (!afterDoubleDash && SENSITIVE_SEPARATE_FLAGS.has(raw.toLowerCase())) {
      result.push(raw);
      const next = argv[i + 1];
      if (next !== undefined && next !== "--") {
        result.push("[REDACTED]");
        i++;
      }
      continue;
    }

    result.push(redactSingleLaunchArg(raw, knownSecrets));
  }

  return result;
}

export function formatLaunchArgsPreview(
  redactedArgs: readonly string[],
): string {
  if (redactedArgs.length === 0) return "";
  return redactedArgs
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (/[\s"']/.test(arg)) {
        return `"${arg.replace(/([\\"])/g, "\\$1")}"`;
      }
      return arg;
    })
    .join(" ");
}

export interface ParsedSourceTarget {
  readonly sourceTarget: string | null;
  readonly sourceSwarm: string | null;
  readonly sourcePath: string | null;
}

export interface SourceTargetOpenSnapshot {
  readonly uri: string;
  readonly swarmUrl: string;
  readonly path: string;
  readonly writable: boolean;
  readonly initialCid: string | null;
}

export interface SourceTargetInput {
  readonly openTarget?: SourceTargetOpenSnapshot | null;
  readonly sessionTarget?: string | null;
  readonly sessionSwarm?: string | null;
  readonly swarmAliasByUrl?: ReadonlyMap<string, string>;
}

function parseIpabUri(uri: string | null | undefined): {
  readonly swarm: string | null;
  readonly path: string | null;
} {
  if (!uri) return { swarm: null, path: null };
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith("ipab://")) {
    return { swarm: null, path: null };
  }
  const rest = trimmed.slice("ipab://".length);
  if (!rest) return { swarm: null, path: null };
  const slashIdx = rest.indexOf("/");
  if (slashIdx === -1) {
    const swarm = rest.trim();
    return { swarm: swarm.length > 0 ? swarm : null, path: null };
  }
  const swarm = rest.slice(0, slashIdx).trim();
  const rawPath = rest.slice(slashIdx).trim();
  const normalizedPath =
    rawPath.length > 0
      ? rawPath.startsWith("/")
        ? rawPath
        : `/${rawPath}`
      : null;
  return {
    swarm: swarm.length > 0 ? swarm : null,
    path: normalizedPath,
  };
}

function resolveSwarmAliasFromUrl(
  swarmUrl: string | null | undefined,
  swarmAliasByUrl?: ReadonlyMap<string, string>,
): string | null {
  if (!swarmUrl) return null;
  const trimmed = swarmUrl.trim();
  if (!trimmed) return null;
  if (trimmed === LOCAL_SWARM_URL || trimmed === "local") {
    return "local";
  }
  return swarmAliasByUrl?.get(trimmed) ?? null;
}

export function parseSourceTarget(
  input: SourceTargetInput,
): ParsedSourceTarget {
  const openTarget = input.openTarget ?? null;
  const rawOpenUri = openTarget ? openTarget.uri.trim() || null : null;
  const rawSessionTarget = input.sessionTarget?.trim() || null;
  const sourceTarget = rawOpenUri ?? rawSessionTarget ?? null;

  const parsedFromOpenUri = parseIpabUri(rawOpenUri);
  const parsedFromSessionTarget = parseIpabUri(rawSessionTarget);

  const rawSessionSwarm = input.sessionSwarm?.trim() || null;
  const sourceSwarm =
    resolveSwarmAliasFromUrl(openTarget?.swarmUrl, input.swarmAliasByUrl) ??
    parsedFromOpenUri.swarm ??
    rawSessionSwarm ??
    parsedFromSessionTarget.swarm ??
    null;

  const rawOpenPath = openTarget ? openTarget.path.trim() || null : null;
  const normalizedOpenPath =
    rawOpenPath !== null
      ? rawOpenPath.startsWith("/")
        ? rawOpenPath
        : `/${rawOpenPath}`
      : null;

  const sourcePath =
    normalizedOpenPath ??
    parsedFromOpenUri.path ??
    parsedFromSessionTarget.path ??
    null;

  return {
    sourceTarget,
    sourceSwarm,
    sourcePath,
  };
}
