import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { openBundle } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import { requireAccountOnlyMany } from "@ipab/hub-protocol/node/protected-files";
import { SWARM_ROOT_METADATA_FILES } from "@ipab/hub-protocol/unixfs";
import { valueCid } from "./local-head.js";
import { IpfsStore } from "@ipab/ipfs-store";
import { nodeError } from "./authoring.js";
import { daemonClientEndpoint } from "./daemon.js";
import { accountIdentity, protectedPath } from "./identity.js";
import {
  LOCAL_SWARM_ALIAS,
  effectiveConfig,
  isLocalSwarm,
  isReservedLocalHost,
  storeConfiguration,
  swarmUrl,
  validateUserConfig,
  type ConfigKey,
  type ConfigValue,
} from "./config.js";
import { listHubSwarms, type HubSwarmEntry } from "./hub-store.js";
import { State, swarmAlias } from "./state.js";
import {
  LOCAL_SWARM_HOLD_OWNER,
  collectLocalSwarmRetentionRoots,
  localSwarmHoldOwner,
} from "./swarm.js";
import {
  DEFAULT_SWARM_APP_PATH,
  parseLocalSwarmRootState,
  resolveSwarmRootPaths,
} from "./swarm-meta.js";
import { bytes } from "./space.js";
import { applyUnixfsMutations } from "./unixfs-tree.js";
import {
  diagnoseStateStorageForDoctor,
  formatPosixMode,
  prepareStateStorage,
  tightenStateStoragePermissions,
  verifyStateLocation,
  verifyStateStorage,
  verifyStateStorageForDoctor,
  type PosixPermissionTightenItem,
} from "./state-storage.js";
import {
  MAX_SQLITE_SNAPSHOT_BYTES,
  validateSqliteWalSnapshot,
} from "./sqlite-wal-snapshot.js";
import { HostError, message } from "./errors.js";
import {
  inspectBundledSkills,
  installBundledSkills,
} from "./bundled-skills.js";
import type { SkillsPort } from "./skills.js";

export type CheckStatus =
  | "ok"
  | "missing"
  | "invalid"
  | "blocked"
  | "not-checked"
  | "update-available"
  | "warning";
export interface DoctorCheck {
  id: string;
  capability: "base" | "swarm";
  required: boolean;
  status: CheckStatus;
  message: string;
  repairable: boolean;
  guidance: string;
}
export interface DoctorReport {
  ready: boolean;
  checks: DoctorCheck[];
  repairs: {
    id: string;
    action: string;
    status: "completed" | "failed" | "skipped";
  }[];
}
export interface DoctorOptions {
  signal?: AbortSignal;
  diagnostic?: (text: string, progress?: boolean) => void;
  fetch?: typeof fetch;
  skillsPort?: SkillsPort;
  fix?: boolean;
  yes?: boolean;
  tty: boolean;
  confirm(text: string, signal?: AbortSignal): Promise<boolean>;
}
async function authorize(
  options: DoctorOptions,
  actions: readonly string[],
): Promise<boolean> {
  const text = `${actions.join("\n")}\nApply these safe repairs? Existing credentials/repos will not be replaced or migrated.`;
  const signal = options.signal;
  if (!signal) return options.confirm(text);
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new HostError("Doctor cancelled."),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([options.confirm(text, signal), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return false;
    throw cause;
  }
}
const BASE_CHECK_IDS = new Set([
  "state",
  "ipab-skill",
  "system-console",
  "daemon",
  "sessions",
  "console-diagnostics",
]);

const SESSIONS_MAX_BYTES = 2 * 1024 * 1024;
const SESSIONS_WARN_BYTES = Math.floor(1.5 * 1024 * 1024);
const HUB_HEALTH_TIMEOUT_MS = 2_000;

function check(
  id: string,
  status: CheckStatus,
  message: string,
  repairable = false,
  guidance = "",
): DoctorCheck {
  return {
    id,
    capability: BASE_CHECK_IDS.has(id) ? "base" : "swarm",
    required: id === "state",
    status,
    message,
    repairable,
    guidance,
  };
}
function ready(report: DoctorReport): boolean {
  return (
    !report.checks.some(
      (item) =>
        item.status === "invalid" ||
        item.status === "blocked" ||
        (item.required && item.status !== "ok"),
    ) && !report.repairs.some((item) => item.status === "failed")
  );
}
const CANONICAL_LEGACY_IDENTITY_SQL =
  "CREATE TABLE identity (id TEXT NOT NULL)";
const CANONICAL_LEGACY_HOLDS_SQL =
  "CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL)";

export async function withStableSqliteSnapshot<T>(
  file: string,
  label: string,
  signal: AbortSignal | undefined,
  inspectDb: (db: DatabaseSync) => T | Promise<T>,
  options?: { readonly maxBytes?: number },
): Promise<T> {
  const maxBytes = options?.maxBytes ?? MAX_SQLITE_SNAPSHOT_BYTES;
  const read = async () => {
    if (
      (await present(`${file}-journal`)) &&
      (await lstat(`${file}-journal`)).size > 0
    )
      throw new HostError(
        `A rollback transaction appeared during ${label} snapshot capture; preserve its journal and retry.`,
        1,
        "STATE_SNAPSHOT_BUSY",
      );
    for (const path of [file, `${file}-wal`]) {
      if (!(await present(path))) continue;
      if ((await lstat(path)).size > maxBytes)
        throw new HostError(
          `${label} exceeds the 256 MiB per-file diagnostic snapshot budget.`,
          1,
          "STATE_SNAPSHOT_BUSY",
        );
    }
    const main = await readFile(file, { signal });
    const wal = (await present(`${file}-wal`))
      ? await readFile(`${file}-wal`, { signal })
      : undefined;
    if (main.length > maxBytes || (wal !== undefined && wal.length > maxBytes))
      throw new HostError(
        `${label} exceeds the 256 MiB per-file diagnostic snapshot budget.`,
        1,
        "STATE_SNAPSHOT_BUSY",
      );
    return { main, wal };
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    let first: Awaited<ReturnType<typeof read>>,
      second: Awaited<ReturnType<typeof read>>;
    try {
      first = await read();
      second = await read();
    } catch (cause) {
      if (nodeError(cause, "ENOENT")) continue;
      throw cause;
    }
    if (
      !first.main.equals(second.main) ||
      (first.wal === undefined
        ? second.wal !== undefined
        : second.wal === undefined || !first.wal.equals(second.wal))
    )
      continue;
    const validation = validateSqliteWalSnapshot(first.main, first.wal, {
      ...(signal ? { signal } : {}),
      maxBytes,
    });
    if (validation.kind === "invalid") {
      throw new HostError(
        `${label} WAL snapshot is invalid: ${validation.reason}`,
        1,
        "INVALID_SQLITE_WAL",
      );
    }
    if (validation.kind === "blocked") {
      throw new HostError(
        `${label} snapshot cannot be safely verified: ${validation.reason}`,
        1,
        "STATE_SNAPSHOT_BUSY",
      );
    }
    const directory = await mkdtemp(join(tmpdir(), "ipab-doctor-snapshot-"));
    let db: DatabaseSync | undefined;
    try {
      if (process.platform !== "win32") await chmod(directory, 0o700);
      const copy = join(directory, "snapshot.sqlite");
      await writeFile(copy, first.main, { mode: 0o600 });
      const hasCommittedWal =
        validation.kind === "valid" &&
        validation.committedFrameCount > 0 &&
        validation.committedWalBytes !== undefined;
      if (hasCommittedWal) {
        await writeFile(`${copy}-wal`, validation.committedWalBytes, {
          mode: 0o600,
        });
      }
      // Only the disposable copy may create SHM or checkpoint committed WAL.
      db = new DatabaseSync(copy);
      if (hasCommittedWal) {
        if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
          throw new HostError(
            `${label} snapshot is not in WAL mode for committed WAL replay.`,
            1,
            "STATE_SNAPSHOT_BUSY",
          );
        }
        const ckpt = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
        if (
          !ckpt ||
          ckpt.busy !== 0 ||
          ckpt.log !== validation.committedFrameCount ||
          ckpt.checkpointed !== validation.committedFrameCount
        ) {
          throw new HostError(
            `${label} WAL replay could not be verified on the diagnostic snapshot; retry when writes have settled.`,
            1,
            "STATE_SNAPSHOT_BUSY",
          );
        }
        const pageCount = db.prepare("PRAGMA page_count").get()?.page_count;
        if (pageCount !== validation.committedDbPages) {
          throw new HostError(
            `${label} WAL replay page count did not match the verified commit; retry when writes have settled.`,
            1,
            "STATE_SNAPSHOT_BUSY",
          );
        }
      }
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
        throw new Error(`Invalid ${label} database snapshot.`);
      return await inspectDb(db);
    } finally {
      try {
        db?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
  throw new HostError(
    `${label} changed during snapshot capture; retry when writes have settled.`,
    1,
    "STATE_SNAPSHOT_BUSY",
  );
}
async function stateSnapshot(
  file: string,
  signal?: AbortSignal,
  options?: { readonly requireLegacyQualification?: boolean },
) {
  return withStableSqliteSnapshot(file, "State", signal, (db) => {
    const schemaRows = db
      .prepare(
        "SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema WHERE name IN ('identity', 'holds', 'config', 'swarms', 'local_swarm')",
      )
      .all();
    const ordinaryTable = (name: string) =>
      schemaRows.find(
        (row) =>
          row.type === "table" &&
          row.name === name &&
          row.tbl_name === name &&
          typeof row.rootpage === "number" &&
          row.rootpage > 0,
      );
    const configTable = ordinaryTable("config");
    const swarmsTable = ordinaryTable("swarms");
    if (!configTable || !swarmsTable) throw new Error("Invalid state schema.");
    const tableColumns = (name: "config" | "swarms") =>
      new Set(
        db
          .prepare(`PRAGMA table_info('${name}')`)
          .all()
          .map((row) => (typeof row.name === "string" ? row.name : "")),
      );
    const configCols = tableColumns("config");
    const swarmsCols = tableColumns("swarms");
    if (
      !configCols.has("key") ||
      !configCols.has("value") ||
      !swarmsCols.has("cid") ||
      !swarmsCols.has("alias")
    )
      throw new Error("Invalid state schema.");
    if (options?.requireLegacyQualification) {
      const identityTable = ordinaryTable("identity");
      const holdsTable = ordinaryTable("holds");
      if (
        !identityTable ||
        identityTable.sql !== CANONICAL_LEGACY_IDENTITY_SQL ||
        !holdsTable ||
        holdsTable.sql !== CANONICAL_LEGACY_HOLDS_SQL
      )
        throw new Error("Unqualified legacy state schema.");
    }
    const hasLocalSwarm = ordinaryTable("local_swarm") !== undefined;
    const localSwarmRow = hasLocalSwarm
      ? db
          .prepare("SELECT head_cid, value_cid FROM local_swarm WHERE id = 1")
          .get()
      : undefined;
    return {
      config: db.prepare("SELECT key,value FROM config").all(),
      swarms: db.prepare("SELECT cid,alias FROM swarms").all(),
      localSwarm:
        localSwarmRow &&
        typeof localSwarmRow.head_cid === "string" &&
        typeof localSwarmRow.value_cid === "string"
          ? {
              headCid: localSwarmRow.head_cid,
              valueCid: localSwarmRow.value_cid,
            }
          : undefined,
    };
  });
}
const SWARM_ROOT_META_NAMES = SWARM_ROOT_METADATA_FILES;

function extractDagCborCids(value: unknown, out: CID[]): void {
  const cid = CID.asCID(value);
  if (cid) {
    out.push(cid);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractDagCborCids(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) extractDagCborCids(child, out);
  }
}

async function readLocalBlockBytes(
  blocksDir: string,
  cidStr: string,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  try {
    const canonical = CID.parse(cidStr).toV1().toString();
    return await readFile(join(blocksDir, canonical), { signal });
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return undefined;
    throw cause;
  }
}

async function isLocalClosureComplete(
  blocksDir: string,
  rootCid: string,
  signal?: AbortSignal,
  cache = new Map<string, boolean>(),
): Promise<boolean> {
  let root: string;
  try {
    root = CID.parse(rootCid).toV1().toString();
  } catch {
    return false;
  }
  const cached = cache.get(root);
  if (cached !== undefined) return cached;
  const stack: string[] = [root];
  const visited = new Set<string>();
  while (stack.length > 0) {
    signal?.throwIfAborted();
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const currentCached = cache.get(current);
    if (currentCached === false) {
      cache.set(root, false);
      return false;
    }
    if (currentCached === true) continue;
    const bytes = await readLocalBlockBytes(blocksDir, current, signal);
    if (!bytes) {
      cache.set(current, false);
      cache.set(root, false);
      return false;
    }
    const parsed = CID.parse(current);
    if (parsed.code === dagPb.code) {
      try {
        const node = dagPb.decode(bytes);
        for (const link of node.Links) {
          stack.push(link.Hash.toV1().toString());
        }
      } catch {
        cache.set(current, false);
        cache.set(root, false);
        return false;
      }
    } else if (parsed.code === dagCbor.code) {
      try {
        const decoded: unknown = dagCbor.decode(bytes);
        const children: CID[] = [];
        extractDagCborCids(decoded, children);
        for (const child of children) {
          stack.push(child.toV1().toString());
        }
      } catch {
        cache.set(current, false);
        cache.set(root, false);
        return false;
      }
    }
  }
  cache.set(root, true);
  return true;
}

async function inspectLocalSwarmConsoleApp(
  blocksDir: string,
  headCid: string,
  signal?: AbortSignal,
): Promise<{ readonly installedCid: string | null }> {
  try {
    signal?.throwIfAborted();
    const canonicalHead = CID.parse(headCid).toV1();
    const headBytes = await readLocalBlockBytes(
      blocksDir,
      canonicalHead.toString(),
      signal,
    );
    if (!headBytes) return { installedCid: null };

    let appPath = DEFAULT_SWARM_APP_PATH;
    try {
      const rootBundle = await openBundle(canonicalHead, {
        shallow: true,
        resolveCid: async (key, req) => {
          const cidStr = key.toV1().toString();
          const data = await readLocalBlockBytes(
            blocksDir,
            cidStr,
            req.signal ?? signal,
          );
          if (!data) throw new Error(`Missing block ${cidStr}`);
          return data;
        },
        ...(signal ? { signal } : {}),
      });
      const rawEntry: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await bytes(
            await rootBundle.readFile(rootBundle.manifest.entry),
            1024 * 1024,
          ),
        ),
      );
      const paths = resolveSwarmRootPaths(
        parseLocalSwarmRootState(rootBundle.schemaKey, rawEntry),
      );
      if (paths.appPath) appPath = paths.appPath;
    } catch {
      signal?.throwIfAborted();
    }

    const segments = [...appPath.split("/").filter(Boolean), "console"];
    let currentCid = canonicalHead.toString();
    let currentBytes: Uint8Array | undefined = headBytes;
    for (let i = 0; i < segments.length; i++) {
      signal?.throwIfAborted();
      if (!currentBytes) return { installedCid: null };
      if (CID.parse(currentCid).code !== dagPb.code) {
        return { installedCid: null };
      }
      const node = dagPb.decode(currentBytes);
      const link = node.Links.find((item) => item.Name === segments[i]);
      if (!link) return { installedCid: null };
      currentCid = link.Hash.toV1().toString();
      if (i < segments.length - 1) {
        currentBytes = await readLocalBlockBytes(blocksDir, currentCid, signal);
      }
    }
    return { installedCid: currentCid };
  } catch (cause) {
    signal?.throwIfAborted();
    void cause;
    return { installedCid: null };
  }
}

interface LocalSwarmDagInspection {
  rootMissing: boolean;
  rootMetadataBroken: boolean;
  brokenPaths: string[];
}

async function inspectLocalSwarmDag(
  blocksDir: string,
  headCid: string,
  signal?: AbortSignal,
  cache = new Map<string, boolean>(),
): Promise<LocalSwarmDagInspection> {
  const headBytes = await readLocalBlockBytes(blocksDir, headCid, signal);
  if (!headBytes) {
    return { rootMissing: true, rootMetadataBroken: false, brokenPaths: [] };
  }
  let headNode: ReturnType<typeof dagPb.decode>;
  try {
    headNode = dagPb.decode(headBytes);
  } catch {
    return { rootMissing: false, rootMetadataBroken: true, brokenPaths: [] };
  }
  const brokenPaths: string[] = [];
  let rootMetadataBroken = false;

  const inspectDirectoryEntry = async (
    path: string,
    targetCid: string,
  ): Promise<void> => {
    signal?.throwIfAborted();
    if (await isLocalClosureComplete(blocksDir, targetCid, signal, cache)) {
      return;
    }
    const bytes = await readLocalBlockBytes(blocksDir, targetCid, signal);
    if (!bytes) {
      brokenPaths.push(path);
      return;
    }
    const parsed = CID.parse(targetCid);
    if (parsed.code !== dagPb.code) {
      brokenPaths.push(path);
      return;
    }
    let node: ReturnType<typeof dagPb.decode>;
    try {
      node = dagPb.decode(bytes);
    } catch {
      brokenPaths.push(path);
      return;
    }
    // Only recurse into plain UnixFS directories (not bundles or chunked files).
    const namedLinks = node.Links.filter((l) => Boolean(l.Name));
    const isBundle = namedLinks.some((l) => l.Name === ".bundle.yaml");
    if (namedLinks.length === 0 || isBundle) {
      brokenPaths.push(path);
      return;
    }
    const before = brokenPaths.length;
    for (const link of namedLinks) {
      await inspectDirectoryEntry(
        `${path}/${link.Name}`,
        link.Hash.toV1().toString(),
      );
    }
    if (brokenPaths.length === before) {
      brokenPaths.push(path);
    }
  };

  for (const link of headNode.Links) {
    if (!link.Name) continue;
    const childCid = link.Hash.toV1().toString();
    if (SWARM_ROOT_META_NAMES.has(link.Name)) {
      if (!(await isLocalClosureComplete(blocksDir, childCid, signal, cache))) {
        rootMetadataBroken = true;
      }
      continue;
    }
    await inspectDirectoryEntry(link.Name, childCid);
  }
  return { rootMissing: false, rootMetadataBroken, brokenPaths };
}

interface LocalSwarmRetentionInspection {
  missingHeadProtection: boolean;
  hasScopedStuckIntents: boolean;
  hasLegacyBrokenState: boolean;
}

async function inspectLocalSwarmRetention(
  dataDir: string,
  stateDir: string,
  headCid: string,
  signal?: AbortSignal,
  cache = new Map<string, boolean>(),
): Promise<LocalSwarmRetentionInspection> {
  const retentionFile = join(dataDir, "retention", "retention.sqlite");
  if (!(await present(retentionFile))) {
    return {
      missingHeadProtection: true,
      hasScopedStuckIntents: false,
      hasLegacyBrokenState: false,
    };
  }
  const canonicalHead = CID.parse(headCid).toV1().toString();
  const scopedOwner = localSwarmHoldOwner(stateDir);
  const blocksDir = join(dataDir, "blocks");
  return withStableSqliteSnapshot(
    retentionFile,
    "Retention",
    signal,
    async (db) => {
      const readOwnerRoots = (owner: string): string[] => {
        const row = db
          .prepare("SELECT roots FROM owners WHERE id = ?")
          .get(owner);
        if (!row || typeof row.roots !== "string") return [];
        const parsed: unknown = JSON.parse(row.roots);
        return Array.isArray(parsed)
          ? parsed.filter((v): v is string => typeof v === "string")
          : [];
      };
      const readOwnerIntents = (owner: string): string[] =>
        db
          .prepare("SELECT cid FROM intents WHERE id = ?")
          .all(owner)
          .map((r) => String(r.cid));

      const scopedRoots = readOwnerRoots(scopedOwner);
      const scopedIntents = readOwnerIntents(scopedOwner);
      const missingHeadProtection = !scopedRoots.includes(canonicalHead);
      const hasScopedStuckIntents = scopedIntents.length > 0;

      const legacyRoots = readOwnerRoots(LOCAL_SWARM_HOLD_OWNER);
      const legacyIntents = readOwnerIntents(LOCAL_SWARM_HOLD_OWNER);
      let hasLegacyBrokenState = false;
      for (const cid of new Set([...legacyRoots, ...legacyIntents])) {
        if (!(await isLocalClosureComplete(blocksDir, cid, signal, cache))) {
          hasLegacyBrokenState = true;
          break;
        }
      }
      return {
        missingHeadProtection,
        hasScopedStuckIntents,
        hasLegacyBrokenState,
      };
    },
  );
}

async function repairLocalSwarm(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  user: Partial<Record<ConfigKey, ConfigValue>>,
  signal?: AbortSignal,
): Promise<void> {
  const items = effectiveConfig(user, { json: false, stateDir }, env);
  const gateway =
    items.find((item) => item.key === "store.gateway")?.value ?? null;
  const storeConfig = await storeConfiguration(gateway, env);
  const blocksDir = join(storeConfig.dataDir, "blocks");
  const scopedOwner = localSwarmHoldOwner(stateDir);
  const state = new State(stateDir, env);
  const store = new IpfsStore(storeConfig);
  try {
    const record = state.localSwarmHead();
    if (!record) return;
    const cache = new Map<string, boolean>();
    const dag = await inspectLocalSwarmDag(
      blocksDir,
      record.headCid,
      signal,
      cache,
    );
    if (dag.rootMissing || dag.rootMetadataBroken) {
      throw new HostError(
        "Local Swarm root block or metadata is missing and cannot be repaired automatically.",
      );
    }

    let finalHeadCid = record.headCid;
    if (dag.brokenPaths.length > 0) {
      const stageSession = store.supportsRetention
        ? `doctor-repair:${randomUUID()}`
        : undefined;
      let stageUsed = false;
      try {
        const stagedBlocks: { cid: CID; bytes: Uint8Array }[] = [];
        const mutated = await applyUnixfsMutations(
          store,
          CID.parse(record.headCid),
          dag.brokenPaths.map((path) => ({ op: "delete" as const, path })),
          stageSession
            ? (cid, bytes) => {
                stagedBlocks.push({ cid, bytes });
                return Promise.resolve();
              }
            : undefined,
        );
        if (stageSession && stagedBlocks.length > 0) {
          stageUsed = true;
          await store.stageBlocks(
            stageSession,
            stagedBlocks,
            signal ? { signal } : {},
          );
        }
        finalHeadCid = mutated.newRootCid.toV1().toString();
        const newValCid = await valueCid({ root: finalHeadCid });
        const repairedRoots = await collectLocalSwarmRetentionRoots(
          store,
          finalHeadCid,
        );
        await store.recoverOwner(scopedOwner, repairedRoots, {
          ...(signal ? { signal } : {}),
        });
        await store.reconcile(scopedOwner, repairedRoots, {
          ...(signal ? { signal } : {}),
        });
        const swapped = state.compareAndSwapLocalSwarmHead(record.valueCid, {
          headCid: finalHeadCid,
          valueCid: newValCid,
          updatedAt: new Date().toISOString(),
        });
        if (!swapped) {
          throw new HostError(
            "Local Swarm HEAD changed concurrently during repair; retry ipab doctor --fix.",
          );
        }
      } finally {
        if (stageUsed && stageSession) {
          await store.discardImport(stageSession).catch(() => {});
        }
      }
    } else {
      const roots = await collectLocalSwarmRetentionRoots(store, finalHeadCid);
      await store.recoverOwner(scopedOwner, roots, {
        ...(signal ? { signal } : {}),
      });
      await store.reconcile(scopedOwner, roots, {
        ...(signal ? { signal } : {}),
      });
    }

    // Clean any broken roots/intents under the legacy unscoped owner while preserving intact roots.
    const retentionFile = join(
      storeConfig.dataDir,
      "retention",
      "retention.sqlite",
    );
    if (await present(retentionFile)) {
      const snapshot = await inspectLocalSwarmRetention(
        storeConfig.dataDir,
        stateDir,
        finalHeadCid,
        signal,
        cache,
      );
      if (snapshot.hasLegacyBrokenState) {
        const legacyDb = new DatabaseSync(retentionFile, { readOnly: true });
        let legacyRoots: string[] = [];
        try {
          const row = legacyDb
            .prepare("SELECT roots FROM owners WHERE id = ?")
            .get(LOCAL_SWARM_HOLD_OWNER);
          if (row && typeof row.roots === "string") {
            const parsed: unknown = JSON.parse(row.roots);
            if (Array.isArray(parsed)) {
              legacyRoots = parsed.filter(
                (v): v is string => typeof v === "string",
              );
            }
          }
        } finally {
          legacyDb.close();
        }
        const intactLegacyRoots: string[] = [];
        for (const cid of legacyRoots) {
          if (await isLocalClosureComplete(blocksDir, cid, signal, cache)) {
            intactLegacyRoots.push(cid);
          }
        }
        await store.recoverOwner(LOCAL_SWARM_HOLD_OWNER, intactLegacyRoots, {
          ...(signal ? { signal } : {}),
        });
        await store.reconcile(LOCAL_SWARM_HOLD_OWNER, intactLegacyRoots, {
          ...(signal ? { signal } : {}),
        });
      }
    }
  } finally {
    state.close();
    await store.close();
  }
}

type DoctorInspectPurpose = "read-only" | "fix";

interface DoctorInspection {
  readonly report: DoctorReport;
  readonly posixPermissionPlan: readonly PosixPermissionTightenItem[];
}

async function inspect(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: Pick<
    DoctorOptions,
    "signal" | "diagnostic" | "skillsPort" | "fetch"
  >,
  purpose: DoctorInspectPurpose,
): Promise<DoctorInspection> {
  const checks: DoctorCheck[] = [];
  const report: DoctorReport = { ready: false, checks, repairs: [] };
  let posixPermissionPlan: readonly PosixPermissionTightenItem[] = [];
  let registry: Awaited<ReturnType<typeof stateSnapshot>>["swarms"] | undefined;
  let localSwarm:
    Awaited<ReturnType<typeof stateSnapshot>>["localSwarm"] | undefined;
  let user: Partial<Record<ConfigKey, ConfigValue>> = {};
  try {
    verifyStateLocation(stateDir, env);
    if (!(await present(stateDir))) {
      checks.push(
        check(
          "state",
          "missing",
          "Local state directory is missing.",
          true,
          "Run ipab doctor --fix.",
        ),
      );
    } else {
      const storageKind =
        purpose === "fix"
          ? (verifyStateStorage(stateDir, env), "marked" as const)
          : verifyStateStorageForDoctor(stateDir, env);
      const file = join(stateDir, "state.sqlite");
      // An active rollback transaction cannot be safely recovered from a copy.
      if (
        (await present(`${file}-journal`)) &&
        (await lstat(`${file}-journal`)).size > 0
      ) {
        checks.push(
          check(
            "state",
            "blocked",
            "State has a nonempty rollback journal; its transaction state cannot be safely verified.",
            false,
            "A journal alone does not prove another process is running. Preserve the sidecars and recover the database through normal SQLite operations before retrying.",
          ),
        );
      } else {
        const mainSize = (await lstat(file)).size;
        const walSize = (await present(`${file}-wal`))
          ? (await lstat(`${file}-wal`)).size
          : 0;
        if (storageKind === "unmarked-candidate" && mainSize === 0) {
          throw new Error("Unmarked legacy state database is empty.");
        }
        if (
          storageKind === "unmarked-candidate" ||
          mainSize > 0 ||
          walSize > 0
        ) {
          const snapshot = await stateSnapshot(file, options.signal, {
            requireLegacyQualification: storageKind === "unmarked-candidate",
          });
          registry = snapshot.swarms;
          localSwarm = snapshot.localSwarm;
          const raw = Object.fromEntries(
            snapshot.config.map((row) => {
              if (typeof row.key !== "string" || typeof row.value !== "string")
                throw new Error("Invalid configuration.");
              return [row.key, JSON.parse(row.value) as unknown];
            }),
          );
          user = validateUserConfig(raw);
        }
        effectiveConfig(user, { json: false, stateDir }, env);
        checks.push(
          check(
            "state",
            "ok",
            storageKind === "unmarked-candidate"
              ? "Legacy unmarked local state and configuration are valid (read-only inspection; not adopted or migrated)."
              : "Local state and configuration are valid.",
          ),
        );
      }
    }
  } catch (cause) {
    options.signal?.throwIfAborted();
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE") {
      const diagnosis = diagnoseStateStorageForDoctor(stateDir, env);
      if (diagnosis.kind === "unexpected-entries") {
        checks.push(
          check(
            "state",
            "invalid",
            diagnosis.message,
            false,
            diagnosis.guidance,
          ),
        );
      } else if (diagnosis.kind === "posix-permissions") {
        if (!diagnosis.marked) {
          checks.push(
            check(
              "state",
              "invalid",
              diagnosis.message,
              false,
              diagnosis.guidance,
            ),
          );
        } else {
          // Verify database health read-only before offering POSIX permission tightening.
          const file = join(stateDir, "state.sqlite");
          try {
            if (
              (await present(`${file}-journal`)) &&
              (await lstat(`${file}-journal`)).size > 0
            ) {
              checks.push(
                check(
                  "state",
                  "blocked",
                  "State has a nonempty rollback journal; permissions cannot be safely tightened while a rollback transaction is pending.",
                  false,
                  "Preserve the sidecars and recover the database through normal SQLite operations before retrying.",
                ),
              );
            } else {
              const mainSize = (await lstat(file)).size;
              const walSize = (await present(`${file}-wal`))
                ? (await lstat(`${file}-wal`)).size
                : 0;
              if (mainSize > 0 || walSize > 0) {
                const snapshot = await stateSnapshot(file, options.signal);
                const raw = Object.fromEntries(
                  snapshot.config.map((row) => {
                    if (
                      typeof row.key !== "string" ||
                      typeof row.value !== "string"
                    )
                      throw new Error("Invalid configuration.");
                    return [row.key, JSON.parse(row.value) as unknown];
                  }),
                );
                user = validateUserConfig(raw);
              }
              effectiveConfig(user, { json: false, stateDir }, env);
              posixPermissionPlan = diagnosis.items;
              checks.push(
                check(
                  "state",
                  "invalid",
                  diagnosis.message,
                  true,
                  diagnosis.guidance,
                ),
              );
            }
          } catch (dbCause) {
            options.signal?.throwIfAborted();
            const dbBusy =
              dbCause instanceof HostError &&
              dbCause.code === "STATE_SNAPSHOT_BUSY";
            const dbInvalidWal =
              dbCause instanceof HostError &&
              dbCause.code === "INVALID_SQLITE_WAL";
            checks.push(
              check(
                "state",
                dbBusy ? "blocked" : "invalid",
                dbBusy || dbInvalidWal
                  ? dbCause.message
                  : `State database or configuration is invalid; refusing automatic permission tightening. ${diagnosis.message}`,
                false,
                "Back up and inspect the existing state/configuration; no permissions or data were changed.",
              ),
            );
          }
        }
      } else if (diagnosis.kind === "unsafe") {
        checks.push(
          check(
            "state",
            "invalid",
            diagnosis.reason,
            false,
            "Back up and inspect the existing state/configuration; no permissions or data were changed.",
          ),
        );
      } else {
        checks.push(
          check(
            "state",
            "invalid",
            "Local state or configuration is invalid or unprotected.",
            false,
            "Back up and inspect the existing state/configuration; no permissions or data were changed.",
          ),
        );
      }
    } else {
      const isBusy =
        cause instanceof HostError && cause.code === "STATE_SNAPSHOT_BUSY";
      const isInvalidWal =
        cause instanceof HostError && cause.code === "INVALID_SQLITE_WAL";
      checks.push(
        check(
          "state",
          isBusy ? "blocked" : "invalid",
          isBusy || isInvalidWal
            ? cause.message
            : "Local state or configuration is invalid or unprotected.",
          false,
          "Back up and inspect the existing state/configuration; no permissions or data were changed.",
        ),
      );
    }
  }
  const home = resolve(env.HOME ?? env.USERPROFILE ?? homedir());
  const parent = join(home, ".ipab"),
    identity = join(parent, "identity");
  try {
    if (!(await present(identity))) {
      if (await present(parent)) {
        await protectedPath(parent, true);
        await requireAccountOnlyMany([parent]);
      }
      if (!(await present(home))) throw new Error("HOME missing.");
      await protectedPath(home, true);
      checks.push(
        check(
          "identity",
          "missing",
          "HOME account identity is missing (optional Swarm component).",
          true,
          "Run ipab doctor --fix.",
        ),
      );
    } else {
      await accountIdentity(env, false, true);
      checks.push(
        check("identity", "ok", "HOME identity is consistent and protected."),
      );
    }
  } catch {
    checks.push(
      check(
        "identity",
        "invalid",
        "Existing HOME identity or its parent path is invalid or unprotected.",
        false,
        "Restore the existing protected key file; do not create a replacement.",
      ),
    );
  }
  let hubSwarms: HubSwarmEntry[] = [];
  try {
    const urls = new Set<string>(),
      aliases = new Set<string>();
    if (checks[0]?.status === "ok") {
      hubSwarms = await listHubSwarms(stateDir);
    }
    if (registry) {
      for (const row of registry) {
        if (
          typeof row.cid !== "string" ||
          (row.alias !== null && typeof row.alias !== "string")
        )
          throw new Error("Invalid registry.");
        const url = swarmUrl(row.cid);
        if (
          url !== row.cid ||
          urls.has(url) ||
          isLocalSwarm(url) ||
          isReservedLocalHost(url)
        )
          throw new Error("Invalid registry.");
        urls.add(url);
        if (row.alias !== null) {
          swarmAlias(row.alias);
          if (row.alias === LOCAL_SWARM_ALIAS || aliases.has(row.alias))
            throw new Error("Duplicate alias.");
          aliases.add(row.alias);
        }
      }
    }
    for (const entry of hubSwarms) {
      swarmAlias(entry.alias);
      if (entry.alias === LOCAL_SWARM_ALIAS || aliases.has(entry.alias))
        throw new Error("Duplicate alias.");
      aliases.add(entry.alias);
      urls.add(entry.url);
    }
    if (
      (registry || checks[0]?.status === "ok") &&
      typeof user["swarm.default"] === "string" &&
      !isLocalSwarm(user["swarm.default"]) &&
      !urls.has(user["swarm.default"])
    )
      throw new Error("Unregistered default.");
    const totalSwarms = urls.size;
    if (registry || checks[0]?.status === "ok") {
      checks.push(
        check(
          "swarm-registry",
          totalSwarms ? "ok" : "missing",
          totalSwarms
            ? "Local Swarm registry is consistent."
            : "No Swarms are registered (optional).",
          false,
          totalSwarms
            ? ""
            : "Use ipab swarm join or ipab swarm connect to prepare sharing.",
        ),
      );
    } else
      checks.push(
        check(
          "swarm-registry",
          checks[0]?.status === "missing" ? "missing" : "not-checked",
          "Local Swarm registry is absent or cannot be checked.",
          false,
          "Resolve local state issues first; no registry was created.",
        ),
      );
  } catch {
    hubSwarms = [];
    checks.push(
      check(
        "swarm-registry",
        "invalid",
        "Existing local Swarm registry is inconsistent.",
        false,
        "Inspect the saved URLs, aliases and default; no registrations were removed.",
      ),
    );
  }
  try {
    const skill = await inspectBundledSkills(options.skillsPort, env);
    checks.push(
      check(
        "ipab-skill",
        skill.status,
        skill.message,
        skill.repairable,
        skill.guidance,
      ),
    );
  } catch (cause) {
    options.signal?.throwIfAborted();
    checks.push(
      check(
        "ipab-skill",
        "invalid",
        `Could not inspect bundled IPAB Skill: ${message(cause)}`,
        false,
        "Inspect Agent directories and the protected Skills ledger; no Skill files were changed.",
      ),
    );
  }
  if (checks[0]?.status === "ok" || checks[0]?.status === "missing") {
    try {
      const items = effectiveConfig(user, { json: false, stateDir }, env);
      const consoleCid = items.find(
        (item) => item.key === "console.cid",
      )?.value;
      const gateway =
        items.find((item) => item.key === "store.gateway")?.value ?? null;
      const storeConfig = await storeConfiguration(gateway, env);
      const blocksDir = join(storeConfig.dataDir, "blocks");
      const { installedCid } = localSwarm
        ? await inspectLocalSwarmConsoleApp(
            blocksDir,
            localSwarm.headCid,
            options.signal,
          )
        : { installedCid: null };

      if (typeof consoleCid !== "string" || !consoleCid) {
        checks.push(
          installedCid
            ? check(
                "system-console",
                "warning",
                `System Console app (${installedCid}) is installed at ipab/apps/console in the local Swarm, but console.cid is not configured to grant host control-plane privileges.`,
                false,
                `Run \`ipab config set console.cid ${installedCid}\` to authorize host privileges for the installed System Console, then launch it with \`ipab exec console\`.`,
              )
            : check(
                "system-console",
                "warning",
                "System Console is not configured (optional; installed separately from @ipab/cli).",
                false,
                "Download app.console.car from https://github.com/silvermoon-work/ipab-apps/releases, install it with `ipab app set console ./app.console.car --swarm local`, then authorize host privileges with `ipab config set console.cid <CID>`.",
              ),
        );
      } else {
        const canonicalConsoleCid = CID.parse(consoleCid).toV1().toString();
        const blockPath = join(blocksDir, canonicalConsoleCid);
        const hasBlock =
          (await present(blockPath)) && (await lstat(blockPath)).isFile();
        if (!hasBlock) {
          checks.push(
            check(
              "system-console",
              "warning",
              `System Console (${canonicalConsoleCid}) is configured via console.cid, but its root block is missing from the local store.`,
              false,
              "Re-install app.console.car from https://github.com/silvermoon-work/ipab-apps/releases with `ipab app set console ./app.console.car --swarm local --replace`, or update `console.cid` via `ipab config set console.cid <CID>`.",
            ),
          );
        } else if (
          !(await isLocalClosureComplete(
            blocksDir,
            canonicalConsoleCid,
            options.signal,
          ))
        ) {
          checks.push(
            check(
              "system-console",
              "warning",
              `System Console (${canonicalConsoleCid}) is configured via console.cid, but its block closure is incomplete in the local store.`,
              false,
              "Re-install app.console.car from https://github.com/silvermoon-work/ipab-apps/releases with `ipab app set console ./app.console.car --swarm local --replace`, or update `console.cid` via `ipab config set console.cid <CID>`.",
            ),
          );
        } else if (installedCid === canonicalConsoleCid) {
          checks.push(
            check(
              "system-console",
              "ok",
              `System Console (${canonicalConsoleCid}) is installed at ipab/apps/console in the local Swarm, authorized via console.cid, and its full block closure is present in the local store.`,
            ),
          );
        } else if (installedCid === null) {
          checks.push(
            check(
              "system-console",
              "ok",
              `System Console (${canonicalConsoleCid}) is configured via console.cid and its full block closure is present in the local store; no short name is registered at ipab/apps/console in the local Swarm.`,
              false,
              `To launch by short name (\`ipab exec console\`), register it with \`ipab app set console ${canonicalConsoleCid} --swarm local\`.`,
            ),
          );
        } else {
          checks.push(
            check(
              "system-console",
              "warning",
              `Host privilege anchor console.cid (${canonicalConsoleCid}) differs from local Swarm ipab/apps/console (${installedCid}); running \`ipab exec console\` will launch without System Console privileges.`,
              false,
              `Align both references: either authorize the installed version with \`ipab config set console.cid ${installedCid}\` or update the alias with \`ipab app set console ${canonicalConsoleCid} --swarm local --replace\`.`,
            ),
          );
        }
      }
    } catch (cause) {
      options.signal?.throwIfAborted();
      checks.push(
        check(
          "system-console",
          "warning",
          `Could not verify System Console configuration: ${message(cause)}`,
          false,
          "Inspect console.cid and local store settings, or re-install app.console.car with `ipab app set console ./app.console.car --swarm local`.",
        ),
      );
    }
  } else {
    checks.push(
      check(
        "system-console",
        "not-checked",
        "System Console configuration cannot be checked while local state is unavailable.",
        false,
        "Resolve local state issues first.",
      ),
    );
  }
  if (checks[0]?.status === "ok") {
    const endpointPath = join(stateDir, "swarm-daemon", "endpoint.json");
    if (!(await present(endpointPath))) {
      checks.push(
        check(
          "daemon",
          "ok",
          "Background IPAB daemon is not running (auto-starts on demand).",
        ),
      );
    } else {
      try {
        const live = await daemonClientEndpoint(stateDir);
        checks.push(
          live
            ? check(
                "daemon",
                "ok",
                `Background IPAB daemon is running (pid ${live.pid}, port ${live.port}).`,
              )
            : check(
                "daemon",
                "warning",
                "Stale or unresponsive daemon endpoint found in swarm-daemon/endpoint.json.",
                false,
                "Run ipab daemon status or ipab daemon restart to recover.",
              ),
        );
      } catch (cause) {
        options.signal?.throwIfAborted();
        checks.push(
          check(
            "daemon",
            "warning",
            `Daemon endpoint is invalid: ${message(cause)}`,
            false,
            "Inspect swarm-daemon/endpoint.json or run ipab daemon restart.",
          ),
        );
      }
    }
    const sessionsPath = join(stateDir, "sessions.json");
    if (!(await present(sessionsPath))) {
      checks.push(
        check(
          "sessions",
          "ok",
          "No persisted session registry (sessions.json).",
        ),
      );
    } else {
      try {
        const stat = await lstat(sessionsPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          checks.push(
            check(
              "sessions",
              "warning",
              "Persisted sessions.json is not a regular file.",
              false,
              "Inspect sessions.json before restarting the daemon.",
            ),
          );
        } else if (stat.size > SESSIONS_MAX_BYTES) {
          checks.push(
            check(
              "sessions",
              "warning",
              `Persisted sessions.json (${stat.size} bytes) exceeds the 2 MiB limit.`,
              false,
              "Prune old sessions with ipab session rm or back up and inspect sessions.json.",
            ),
          );
        } else {
          JSON.parse(
            await readFile(sessionsPath, {
              encoding: "utf8",
              signal: options.signal,
            }),
          );
          checks.push(
            stat.size > SESSIONS_WARN_BYTES
              ? check(
                  "sessions",
                  "warning",
                  `Persisted sessions.json is approaching the 2 MiB limit (${stat.size} bytes).`,
                  false,
                  "Prune old sessions with ipab session rm.",
                )
              : check(
                  "sessions",
                  "ok",
                  `Persisted sessions.json is valid (${stat.size} bytes).`,
                ),
          );
        }
      } catch (cause) {
        options.signal?.throwIfAborted();
        checks.push(
          check(
            "sessions",
            "warning",
            `Persisted sessions.json is unreadable or malformed: ${message(cause)}`,
            false,
            "Back up and inspect sessions.json before restarting the daemon.",
          ),
        );
      }
    }
    const diagnosticsPath = join(stateDir, "console-diagnostics.sqlite");
    if (!(await present(diagnosticsPath))) {
      checks.push(
        check(
          "console-diagnostics",
          "ok",
          "No console diagnostics journal yet.",
        ),
      );
    } else {
      try {
        await withStableSqliteSnapshot(
          diagnosticsPath,
          "Console diagnostics",
          options.signal,
          () => true,
        );
        checks.push(
          check(
            "console-diagnostics",
            "ok",
            "Console diagnostics journal is valid.",
          ),
        );
      } catch (cause) {
        options.signal?.throwIfAborted();
        checks.push(
          check(
            "console-diagnostics",
            "warning",
            `Console diagnostics journal could not be verified: ${message(cause)}`,
            false,
            "Back up and inspect console-diagnostics.sqlite.",
          ),
        );
      }
    }
    if (hubSwarms.length > 0) {
      const fetchImpl = options.fetch ?? fetch;
      const unreachable: string[] = [];
      for (const entry of hubSwarms) {
        options.signal?.throwIfAborted();
        const probeController = new AbortController();
        const timer = setTimeout(() => {
          probeController.abort(new Error("Hub health check timed out."));
        }, HUB_HEALTH_TIMEOUT_MS);
        const onParentAbort = () => {
          probeController.abort(options.signal?.reason);
        };
        options.signal?.addEventListener("abort", onParentAbort, {
          once: true,
        });
        try {
          const response = await fetchImpl(`${entry.url}/v1/info`, {
            method: "GET",
            signal: probeController.signal,
          });
          if (!response.ok) {
            unreachable.push(`${entry.alias} (HTTP ${response.status})`);
          }
        } catch {
          options.signal?.throwIfAborted();
          unreachable.push(entry.alias);
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onParentAbort);
        }
      }
      checks.push(
        unreachable.length === 0
          ? check(
              "hub-health",
              "ok",
              `All ${hubSwarms.length} registered Hub Swarm(s) are reachable.`,
            )
          : check(
              "hub-health",
              "warning",
              `Hub Swarm(s) unreachable: ${unreachable.join(", ")} (verified offline cache remains readable).`,
              false,
              "Check network connectivity or run ipab swarm status.",
            ),
      );
    }
  } else {
    checks.push(
      check(
        "daemon",
        "not-checked",
        "Daemon status cannot be checked while local state is unavailable.",
        false,
        "Resolve local state issues first.",
      ),
      check(
        "sessions",
        "not-checked",
        "Persisted session registry cannot be checked while local state is unavailable.",
        false,
        "Resolve local state issues first.",
      ),
      check(
        "console-diagnostics",
        "not-checked",
        "Console diagnostics journal cannot be checked while local state is unavailable.",
        false,
        "Resolve local state issues first.",
      ),
    );
  }
  if (checks[0]?.status === "ok" && localSwarm) {
    try {
      const items = effectiveConfig(user, { json: false, stateDir }, env);
      const gateway =
        items.find((item) => item.key === "store.gateway")?.value ?? null;
      const storeConfig = await storeConfiguration(gateway, env);
      const blocksDir = join(storeConfig.dataDir, "blocks");
      const cache = new Map<string, boolean>();
      const dag = await inspectLocalSwarmDag(
        blocksDir,
        localSwarm.headCid,
        options.signal,
        cache,
      );
      if (dag.rootMissing || dag.rootMetadataBroken) {
        checks.push(
          check(
            "local-swarm",
            "invalid",
            `Local Swarm HEAD (${localSwarm.headCid}) is missing its root block or root metadata in the local store.`,
            false,
            "Restore missing blocks into the local store or import complete content before retrying.",
          ),
        );
      } else {
        const ret = await inspectLocalSwarmRetention(
          storeConfig.dataDir,
          stateDir,
          localSwarm.headCid,
          options.signal,
          cache,
        );
        const problems: string[] = [];
        if (dag.brokenPaths.length > 0) {
          problems.push(
            `missing local content blocks under path(s): ${dag.brokenPaths.join(", ")}`,
          );
        }
        if (ret.missingHeadProtection) {
          problems.push(
            `HEAD (${localSwarm.headCid}) is not protected by its scoped retention owner`,
          );
        }
        if (ret.hasScopedStuckIntents || ret.hasLegacyBrokenState) {
          problems.push(
            "unfinished or broken local-swarm retention intents remain in retention.sqlite",
          );
        }
        if (problems.length > 0) {
          checks.push(
            check(
              "local-swarm",
              "invalid",
              `Local Swarm has ${problems.join("; ")}.`,
              true,
              "Run ipab doctor --fix to prune broken dangling paths (preserving all intact paths) and repair local Swarm retention.",
            ),
          );
        } else {
          checks.push(
            check(
              "local-swarm",
              "ok",
              "Local Swarm HEAD and retention state are consistent.",
            ),
          );
        }
      }
    } catch (cause) {
      options.signal?.throwIfAborted();
      checks.push(
        check(
          "local-swarm",
          "invalid",
          `Could not verify Local Swarm integrity: ${message(cause)}`,
          false,
          "Inspect local state and store retention state.",
        ),
      );
    }
  }
  report.ready = ready(report);
  options.signal?.throwIfAborted();
  return { report, posixPermissionPlan };
}
function formatSkillRepairAction(detail: string): string {
  const trimmed = detail.trim().replace(/\.+$/, "");
  const stripped = trimmed.replace(/^Bundled IPAB Skill\b[:\s]*/i, "");
  return stripped
    ? `Install/update bundled IPAB Skill: ${stripped}`
    : "Install/update bundled IPAB Skill";
}
function formatPosixPermissionAction(item: PosixPermissionTightenItem): string {
  return `Tighten POSIX permissions on ${item.path}${item.directory ? "/" : ""} (${formatPosixMode(item.currentMode)} -> ${formatPosixMode(item.targetMode)})`;
}
export async function doctorDevice(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: DoctorOptions,
): Promise<DoctorReport> {
  options.signal?.throwIfAborted();
  const purpose: DoctorInspectPurpose = options.fix ? "fix" : "read-only";
  let inspection = await inspect(stateDir, env, options, purpose);
  let report = inspection.report;
  if (!options.fix) return report;
  const state = report.checks.find((item) => item.id === "state")!;

  if (
    state.status === "invalid" &&
    state.repairable &&
    inspection.posixPermissionPlan.length > 0
  ) {
    const plan = inspection.posixPermissionPlan;
    const plannedActions = plan.map((item) => ({
      item,
      id: "state",
      action: formatPosixPermissionAction(item),
    }));
    for (const entry of plannedActions) {
      options.diagnostic?.(`Planned repair: ${entry.action}.`);
    }
    options.diagnostic?.(
      "Note: tightening permissions does not undo prior exposure.",
    );
    if (
      !options.yes &&
      (!options.tty ||
        !(await authorize(options, [
          ...plannedActions.map((entry) => entry.action),
          "Note: tightening permissions does not undo prior exposure.",
        ])))
    ) {
      options.diagnostic?.(
        "Repairs were not authorized; use ipab doctor --fix --yes outside an interactive terminal.",
      );
      report.repairs = plannedActions.map(({ id, action }) => ({
        id,
        action,
        status: "skipped" as const,
      }));
      report.ready = false;
      return report;
    }

    const repairs: DoctorReport["repairs"] = [];
    options.signal?.throwIfAborted();
    try {
      const current = await inspect(stateDir, env, options, "fix");
      const currentState = current.report.checks.find(
        (entry) => entry.id === "state",
      )!;
      if (currentState.status === "ok") {
        for (const { id, action } of plannedActions) {
          repairs.push({ id, action, status: "skipped" });
        }
      } else if (
        !currentState.repairable ||
        current.posixPermissionPlan.length === 0
      ) {
        for (const { id, action } of plannedActions) {
          options.diagnostic?.(
            `Repair failed: ${action}. State storage is no longer eligible for safe permission tightening.`,
          );
          repairs.push({ id, action, status: "failed" });
        }
      } else {
        const results = tightenStateStoragePermissions(stateDir, plan, env);
        for (const result of results) {
          const action = formatPosixPermissionAction(result.item);
          if (result.status === "failed") {
            options.diagnostic?.(
              `Repair failed: ${action}. ${result.error ?? "Permission tightening failed."} Existing data was not replaced; inspect the state directory and retry.`,
            );
          }
          repairs.push({ id: "state", action, status: result.status });
        }
      }
    } catch (cause) {
      options.signal?.throwIfAborted();
      const detail = message(cause);
      for (const { id, action } of plannedActions) {
        options.diagnostic?.(
          `Repair failed: ${action}. ${detail} Existing data was not replaced; inspect the state directory and retry.`,
        );
        repairs.push({ id, action, status: "failed" });
      }
    }
    inspection = await inspect(stateDir, env, options, "fix");
    report = inspection.report;
    report.repairs = repairs;
    report.ready = ready(report);
    options.signal?.throwIfAborted();
    return report;
  }

  const actions = report.checks
    .filter((item) => item.repairable)
    .filter(
      (item) =>
        item.id === "state" || state.status === "ok" || state.repairable,
    )
    .map((item) => ({
      id: item.id,
      action:
        item.id === "identity"
          ? "Create missing protected HOME account identity"
          : item.id === "ipab-skill"
            ? formatSkillRepairAction(item.message)
            : item.id === "local-swarm"
              ? `Repair Local Swarm HEAD & retention: ${item.message}`
              : "Create missing protected local state",
    }));
  if (!actions.length) return report;
  for (const item of actions)
    options.diagnostic?.(`Planned repair: ${item.action}.`);
  if (
    !options.yes &&
    (!options.tty ||
      !(await authorize(
        options,
        actions.map((item) => item.action),
      )))
  ) {
    options.diagnostic?.(
      "Repairs were not authorized; use ipab doctor --fix --yes outside an interactive terminal.",
    );
    report.repairs = actions.map((item) => ({
      ...item,
      status: "skipped" as const,
    }));
    report.ready = false;
    return report;
  }
  const repairs: DoctorReport["repairs"] = [];
  for (const action of actions) {
    options.signal?.throwIfAborted();
    try {
      // Inspect again immediately before each action; concurrent actors may
      // have filled a missing resource or made its path unsafe.
      const current = (await inspect(stateDir, env, options, "fix")).report;
      const item = current.checks.find((entry) => entry.id === action.id)!;
      if (item.status === "ok") {
        repairs.push({ ...action, status: "skipped" });
        continue;
      }
      if (!item.repairable) throw new Error("Repair is no longer safe.");
      if (
        action.id !== "state" &&
        current.checks.find((entry) => entry.id === "state")?.status !== "ok"
      )
        throw new Error("State dependency is invalid.");
      if (action.id === "state") prepareStateStorage(stateDir, env);
      else if (action.id === "identity") await accountIdentity(env, true, true);
      else if (action.id === "ipab-skill") {
        await installBundledSkills(
          env,
          (text) => options.diagnostic?.(text),
          options.skillsPort,
        );
      } else if (action.id === "local-swarm") {
        const snapshot = await stateSnapshot(
          join(stateDir, "state.sqlite"),
          options.signal,
        );
        const raw = Object.fromEntries(
          snapshot.config.map((row) => [
            String(row.key),
            JSON.parse(String(row.value)) as unknown,
          ]),
        );
        await repairLocalSwarm(
          stateDir,
          env,
          validateUserConfig(raw),
          options.signal,
        );
      }
      repairs.push({ ...action, status: "completed" });
    } catch (cause) {
      options.signal?.throwIfAborted();
      options.diagnostic?.(
        `Repair failed: ${action.action}. ${message(cause)} Existing resources were not replaced; inspect the protected installation/cache and retry.`,
      );
      repairs.push({ ...action, status: "failed" });
    }
  }
  report = (await inspect(stateDir, env, options, "fix")).report;
  report.repairs = repairs;
  report.ready = ready(report);
  options.signal?.throwIfAborted();
  return report;
}
export function doctorText(report: DoctorReport): string {
  return [
    ...report.checks.map(
      (item) =>
        `${item.status.toUpperCase().padEnd(17)} ${item.message}${item.guidance ? `\n  ${item.guidance}` : ""}`,
    ),
    ...report.repairs.map(
      (item) => `${item.status.toUpperCase()} ${item.action}`,
    ),
    report.ready
      ? "Local operations are ready. Optional Swarm and System Console readiness is shown above."
      : "Not ready; resolve the reported issues.",
  ].join("\n");
}
