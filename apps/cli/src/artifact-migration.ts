import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import {
  LEGACY_V0_ARTIFACT_SCHEMA_CID,
  RFC3339_TIMESTAMP_PATTERN,
  artifactType,
  legacyV0ArtifactType,
  type Artifact,
} from "@ipab/bundle/swarm-state/contract";
import { LOCAL_SWARM_URL } from "./config.js";
import { HostError, object } from "./errors.js";
import {
  jsonBundle,
  pointer,
  readSnapshot,
  swarmRootSkipFiles,
  typedJson,
  type SwarmContext,
} from "./swarm.js";
import { applyUnixfsMutations, walkUnixfsNames } from "./unixfs-tree.js";

const rfc3339Pattern = new RegExp(RFC3339_TIMESTAMP_PATTERN, "u");
const MAX_HISTORY_DEPTH = 1024;

export interface MigratedArtifactEntry {
  readonly path: string;
  readonly oldCid: string;
  readonly newCid: string;
  readonly historyMigratedCount: number;
  readonly normalizedTimestamp: boolean;
}

export interface MigrateLegacyArtifactsOptions {
  readonly dryRun?: boolean;
  readonly fallbackTimestamp?: string;
}

export interface MigrateLegacyArtifactsResult {
  readonly dryRun: boolean;
  readonly previousHeadCid: string;
  readonly headCid: string;
  readonly migratedCount: number;
  readonly entries: readonly MigratedArtifactEntry[];
}

export function normalizeArtifactTimestamp(
  raw: string,
  fallbackTimestamp: string,
): { readonly timestamp: string; readonly normalized: boolean } {
  if (rfc3339Pattern.test(raw) && Number.isFinite(Date.parse(raw))) {
    return { timestamp: raw, normalized: false };
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return { timestamp: new Date(parsed).toISOString(), normalized: true };
  }
  if (
    !rfc3339Pattern.test(fallbackTimestamp) ||
    !Number.isFinite(Date.parse(fallbackTimestamp))
  ) {
    throw new HostError(
      "fallbackTimestamp must be a valid RFC 3339 date-time string.",
    );
  }
  return { timestamp: fallbackTimestamp, normalized: true };
}

function parseLegacyArtifactPayload(value: unknown): {
  value: string;
  previous?: string;
  timestamp: string;
} {
  const data = object(value, "Legacy Artifact");
  if (
    Object.keys(data).some(
      (key) => !["value", "previous", "timestamp"].includes(key),
    ) ||
    typeof data.value !== "string" ||
    typeof data.timestamp !== "string" ||
    (data.previous !== undefined && typeof data.previous !== "string")
  ) {
    throw new HostError("Invalid legacy Artifact payload.");
  }
  const canonicalValue = CID.parse(data.value).toV1().toString();
  const canonicalPrevious =
    data.previous !== undefined
      ? CID.parse(data.previous).toV1().toString()
      : undefined;
  return {
    value: canonicalValue,
    timestamp: data.timestamp,
    ...(canonicalPrevious !== undefined ? { previous: canonicalPrevious } : {}),
  };
}

/**
 * One-time migration for Local Swarm entries referencing legacy v0 Artifact Bundles
 * (whose schema lacked the RFC3339 timestamp pattern). Re-packs each legacy Artifact
 * (and its legacy `previous` chain) with the current normalized `artifactType` and
 * updates Local Swarm HEAD atomically via CAS.
 */
export async function migrateLegacyLocalSwarmArtifacts(
  context: SwarmContext,
  options: MigrateLegacyArtifactsOptions = {},
): Promise<MigrateLegacyArtifactsResult> {
  const dryRun = options.dryRun === true;
  const fallbackTimestamp =
    options.fallbackTimestamp ?? new Date().toISOString();
  const head = await pointer(context, LOCAL_SWARM_URL);
  const current = await head.read();
  const previousHeadCid = current.root;
  const parsedRoot = CID.parse(previousHeadCid).toV1();
  const snapshot = await readSnapshot(context.store, previousHeadCid);
  const walked = await walkUnixfsNames(context.store, parsedRoot, {
    skipRootFiles: swarmRootSkipFiles(snapshot),
    stopAtBundle: true,
  });

  const migratedCache = new Map<
    string,
    { newCid: string; historyCount: number; normalizedTimestamp: boolean }
  >();
  const visiting = new Set<string>();

  const migrateArtifactCid = async (
    oldCidStr: string,
    depth: number,
  ): Promise<{
    newCid: string;
    historyCount: number;
    normalizedTimestamp: boolean;
  }> => {
    const canonicalOld = CID.parse(oldCidStr).toV1().toString();
    const cached = migratedCache.get(canonicalOld);
    if (cached) return cached;
    if (depth > MAX_HISTORY_DEPTH) {
      throw new HostError(
        `Legacy Artifact history depth exceeds ${String(MAX_HISTORY_DEPTH)}.`,
      );
    }
    if (visiting.has(canonicalOld)) {
      throw new HostError(
        `Cycle detected while migrating legacy Artifact ${canonicalOld}.`,
      );
    }
    visiting.add(canonicalOld);
    try {
      const legacyPayload = parseLegacyArtifactPayload(
        await typedJson(context.store, canonicalOld, legacyV0ArtifactType),
      );
      const { timestamp, normalized } = normalizeArtifactTimestamp(
        legacyPayload.timestamp,
        fallbackTimestamp,
      );
      let nextPrevious = legacyPayload.previous;
      let historyCount = 0;
      let anyNormalized = normalized;
      if (legacyPayload.previous) {
        const prevParsed = CID.parse(legacyPayload.previous).toV1();
        if (prevParsed.code === dagPb.code) {
          let prevIsLegacy = false;
          try {
            const prevShallow = await openBundle(prevParsed, {
              shallow: true,
              resolveCid: (cid) => context.store.block.get(cid.toString()),
            });
            prevIsLegacy =
              prevShallow.schemaKey === LEGACY_V0_ARTIFACT_SCHEMA_CID;
          } catch {
            prevIsLegacy = false;
          }
          if (prevIsLegacy) {
            const migratedPrev = await migrateArtifactCid(
              prevParsed.toString(),
              depth + 1,
            );
            nextPrevious = migratedPrev.newCid;
            historyCount = 1 + migratedPrev.historyCount;
            anyNormalized = anyNormalized || migratedPrev.normalizedTimestamp;
          }
        }
      }
      const nextArtifact: Artifact = {
        value: legacyPayload.value,
        timestamp,
        ...(nextPrevious !== undefined ? { previous: nextPrevious } : {}),
      };
      const newCid = dryRun
        ? canonicalOld
        : await jsonBundle(context.store, artifactType, nextArtifact);
      const result = {
        newCid,
        historyCount,
        normalizedTimestamp: anyNormalized,
      };
      migratedCache.set(canonicalOld, result);
      return result;
    } finally {
      visiting.delete(canonicalOld);
    }
  };

  const entries: MigratedArtifactEntry[] = [];
  const mutations: Array<{ op: "set"; path: string; targetCid: CID }> = [];

  for (const entry of walked.entries) {
    let parsedTarget: CID;
    try {
      parsedTarget = CID.parse(entry.targetCid).toV1();
    } catch {
      continue;
    }
    if (parsedTarget.code !== dagPb.code) continue;
    let isLegacy: boolean;
    try {
      const shallow = await openBundle(parsedTarget, {
        shallow: true,
        resolveCid: (cid) => context.store.block.get(cid.toString()),
      });
      isLegacy = shallow.schemaKey === LEGACY_V0_ARTIFACT_SCHEMA_CID;
    } catch {
      continue;
    }
    if (!isLegacy) continue;
    const migrated = await migrateArtifactCid(parsedTarget.toString(), 0);
    entries.push({
      path: entry.name,
      oldCid: parsedTarget.toString(),
      newCid: migrated.newCid,
      historyMigratedCount: migrated.historyCount,
      normalizedTimestamp: migrated.normalizedTimestamp,
    });
    if (!dryRun) {
      mutations.push({
        op: "set",
        path: entry.name,
        targetCid: CID.parse(migrated.newCid).toV1(),
      });
    }
  }

  if (dryRun || mutations.length === 0) {
    return {
      dryRun,
      previousHeadCid,
      headCid: previousHeadCid,
      migratedCount: entries.length,
      entries,
    };
  }

  const { newRootCid } = await applyUnixfsMutations(
    context.store,
    parsedRoot,
    mutations,
  );
  const nextHeadCid = newRootCid.toV1().toString();
  await head.write(
    nextHeadCid,
    current.cid,
    `migrate-artifacts:${nextHeadCid}`,
  );
  return {
    dryRun: false,
    previousHeadCid,
    headCid: nextHeadCid,
    migratedCount: entries.length,
    entries,
  };
}
