import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { atomicWriteJsonDurable, withFileLock } from "./hub-store.js";

export const DEFAULT_HUB_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const INDEX_FILENAME = "hub-cache-index.json";
const FLUSH_DEBOUNCE_MS = 250;

export interface HubCacheBlockEntry {
  size: number;
  lastAccessedAt: number;
  swarms: string[];
}

interface HubCacheIndexFile {
  v: 1;
  blocks: Record<string, HubCacheBlockEntry>;
}

export interface HubCacheGcResult {
  readonly removedBlocks: number;
  readonly reclaimedBytes: number;
  readonly retainedBlocks: number;
  readonly retainedBytes: number;
}

export interface HubCacheReclaimResult {
  readonly removedBlocks: number;
  readonly reclaimedBytes: number;
}

function isWindowsLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function parseMaxCacheBytes(
  override: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (
    override !== undefined &&
    Number.isSafeInteger(override) &&
    override >= 0
  ) {
    return override;
  }
  const raw = env.IPAB_HUB_CACHE_MAX_BYTES?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_HUB_CACHE_MAX_BYTES;
}

async function safeUnlinkBlock(
  blocksDir: string,
  cidV1: string,
): Promise<number> {
  const path = join(blocksDir, cidV1);
  let size: number;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return 0;
    size = info.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  const trash = join(blocksDir, `.gc-trash-${randomUUID()}`);
  try {
    await rename(path, trash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  try {
    await unlink(trash);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT" && !isWindowsLockError(error)) throw error;
  }
  return size;
}

export class HubCacheManager {
  readonly cacheDir: string;
  readonly maxBytes: number;
  private readonly now: () => number;
  private readonly pendingSwarmsByCid = new Map<
    string,
    { lastAccessedAt: number; swarms: Set<string> }
  >();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushInFlight: Promise<void> | undefined;
  private closed = false;

  constructor(options: {
    readonly cacheDir: string;
    readonly maxBytes?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: () => number;
  }) {
    this.cacheDir = options.cacheDir;
    this.maxBytes = parseMaxCacheBytes(
      options.maxBytes,
      options.env ?? process.env,
    );
    this.now = options.now ?? (() => Date.now());
  }

  private get indexPath(): string {
    return join(this.cacheDir, INDEX_FILENAME);
  }

  private get lockPath(): string {
    return `${this.indexPath}.lock`;
  }

  private get blocksDir(): string {
    return join(this.cacheDir, "blocks");
  }

  private async readIndex(): Promise<HubCacheIndexFile> {
    try {
      const text = await readFile(this.indexPath, "utf8");
      const raw = JSON.parse(text) as Partial<HubCacheIndexFile> | null;
      if (
        raw &&
        typeof raw === "object" &&
        raw.v === 1 &&
        raw.blocks &&
        typeof raw.blocks === "object" &&
        !Array.isArray(raw.blocks)
      ) {
        const clean: Record<string, HubCacheBlockEntry> = {};
        for (const [cid, entry] of Object.entries(raw.blocks)) {
          if (
            typeof entry.size === "number" &&
            Number.isFinite(entry.size) &&
            entry.size >= 0 &&
            typeof entry.lastAccessedAt === "number" &&
            Number.isFinite(entry.lastAccessedAt) &&
            Array.isArray(entry.swarms)
          ) {
            clean[cid] = {
              size: entry.size,
              lastAccessedAt: entry.lastAccessedAt,
              swarms: entry.swarms.filter(
                (item): item is string =>
                  typeof item === "string" && item.length > 0,
              ),
            };
          }
        }
        return { v: 1, blocks: clean };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        // Treat corrupted cache index as empty; blocks directory will be reconciled on GC.
      }
    }
    return { v: 1, blocks: {} };
  }

  private async writeIndex(index: HubCacheIndexFile): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true });
    await atomicWriteJsonDurable(this.indexPath, index);
  }

  recordAccess(swarmKey: string, cids: readonly string[]): void {
    if (this.closed || cids.length === 0) return;
    const ts = this.now();
    for (const rawCid of cids) {
      let key: string;
      try {
        key = CID.parse(rawCid).toV1().toString();
      } catch {
        continue;
      }
      let item = this.pendingSwarmsByCid.get(key);
      if (!item) {
        item = { lastAccessedAt: ts, swarms: new Set<string>() };
        this.pendingSwarmsByCid.set(key, item);
      } else {
        item.lastAccessedAt = Math.max(item.lastAccessedAt, ts);
      }
      item.swarms.add(swarmKey);
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.flush().catch(() => {});
      }, FLUSH_DEBOUNCE_MS);
      this.flushTimer.unref();
    }
  }

  async flush(options?: {
    readonly protectedCids?: ReadonlySet<string>;
  }): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.flushInFlight) {
      await this.flushInFlight;
    }
    if (this.pendingSwarmsByCid.size === 0) return;

    const batch = new Map(this.pendingSwarmsByCid);
    this.pendingSwarmsByCid.clear();

    const run = withFileLock(this.lockPath, async () => {
      const index = await this.readIndex();
      for (const [cid, pending] of batch) {
        let existing = index.blocks[cid];
        if (!existing) {
          let size: number;
          try {
            const info = await lstat(join(this.blocksDir, cid));
            if (!info.isFile() || info.isSymbolicLink()) continue;
            size = info.size;
          } catch {
            continue;
          }
          existing = {
            size,
            lastAccessedAt: pending.lastAccessedAt,
            swarms: [...pending.swarms],
          };
          index.blocks[cid] = existing;
        } else {
          existing.lastAccessedAt = Math.max(
            existing.lastAccessedAt,
            pending.lastAccessedAt,
          );
          const merged = new Set(existing.swarms);
          for (const s of pending.swarms) merged.add(s);
          existing.swarms = [...merged];
        }
      }

      // Enforce capacity budget via LRU eviction if total tracked bytes exceed maxBytes.
      let totalBytes = 0;
      for (const entry of Object.values(index.blocks)) {
        totalBytes += entry.size;
      }
      if (totalBytes > this.maxBytes) {
        const protectedSet = options?.protectedCids;
        const candidates = Object.entries(index.blocks)
          .filter(([cid]) => !protectedSet?.has(cid))
          .sort(
            ([cidA, a], [cidB, b]) =>
              a.lastAccessedAt - b.lastAccessedAt ||
              (cidA < cidB ? -1 : cidA > cidB ? 1 : 0),
          );
        for (const [cid, entry] of candidates) {
          if (totalBytes <= this.maxBytes) break;
          await safeUnlinkBlock(this.blocksDir, cid).catch(() => 0);
          delete index.blocks[cid];
          totalBytes = Math.max(0, totalBytes - entry.size);
        }
      }

      await this.writeIndex(index);
    });

    this.flushInFlight = run;
    try {
      await run;
    } finally {
      if (this.flushInFlight === run) {
        this.flushInFlight = undefined;
      }
    }
  }

  async reclaimSwarm(
    swarmKey: string,
    options?: { readonly protectedCids?: ReadonlySet<string> },
  ): Promise<HubCacheReclaimResult> {
    await this.flush(options);
    return withFileLock(this.lockPath, async () => {
      const index = await this.readIndex();
      let removedBlocks = 0;
      let reclaimedBytes = 0;
      let changed = false;

      for (const [cid, entry] of Object.entries(index.blocks)) {
        if (!entry.swarms.includes(swarmKey)) continue;
        changed = true;
        entry.swarms = entry.swarms.filter((item) => item !== swarmKey);
        if (entry.swarms.length === 0 && !options?.protectedCids?.has(cid)) {
          const bytes = await safeUnlinkBlock(this.blocksDir, cid).catch(
            () => 0,
          );
          delete index.blocks[cid];
          removedBlocks += 1;
          reclaimedBytes += bytes || entry.size;
        }
      }

      if (changed) {
        await this.writeIndex(index);
      }
      return { removedBlocks, reclaimedBytes };
    });
  }

  async gc(options: {
    readonly activeSwarmKeys: ReadonlySet<string>;
    readonly protectedCids?: ReadonlySet<string>;
    readonly maxBytes?: number;
  }): Promise<HubCacheGcResult> {
    await this.flush({
      ...(options.protectedCids
        ? { protectedCids: options.protectedCids }
        : {}),
    });
    const budget = options.maxBytes ?? this.maxBytes;

    return withFileLock(this.lockPath, async () => {
      const index = await this.readIndex();
      const onDisk = new Map<string, { size: number; mtimeMs: number }>();

      let names: string[];
      try {
        names = await readdir(this.blocksDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          names = [];
        } else {
          throw error;
        }
      }

      for (const name of names) {
        if (name.startsWith(".gc-trash-")) {
          await unlink(join(this.blocksDir, name)).catch(() => {});
          continue;
        }
        let canonical: string;
        try {
          canonical = CID.parse(name).toV1().toString();
        } catch {
          continue;
        }
        if (canonical !== name) continue;
        try {
          const info = await lstat(join(this.blocksDir, name));
          if (!info.isFile() || info.isSymbolicLink()) continue;
          onDisk.set(name, { size: info.size, mtimeMs: info.mtimeMs });
        } catch {
          continue;
        }
      }

      // Drop stale index rows whose block files no longer exist on disk.
      for (const cid of Object.keys(index.blocks)) {
        if (!onDisk.has(cid)) {
          delete index.blocks[cid];
        }
      }

      // Reconcile untracked on-disk blocks into index.
      for (const [cid, disk] of onDisk) {
        const existing = index.blocks[cid];
        if (!existing) {
          index.blocks[cid] = {
            size: disk.size,
            lastAccessedAt: Math.round(disk.mtimeMs),
            swarms: [],
          };
        } else {
          existing.size = disk.size;
        }
      }

      let removedBlocks = 0;
      let reclaimedBytes = 0;
      const protectedSet = options.protectedCids;

      // Phase 1: Reclaim blocks exclusively belonging to removed/inactive Swarms.
      for (const [cid, entry] of Object.entries(index.blocks)) {
        if (entry.swarms.length === 0) continue;
        const remaining = entry.swarms.filter((s) =>
          options.activeSwarmKeys.has(s),
        );
        entry.swarms = remaining;
        if (remaining.length === 0 && !protectedSet?.has(cid)) {
          const removed = await safeUnlinkBlock(this.blocksDir, cid).catch(
            () => 0,
          );
          delete index.blocks[cid];
          onDisk.delete(cid);
          removedBlocks += 1;
          reclaimedBytes += removed || entry.size;
        }
      }

      // Phase 2: Enforce capacity budget via LRU eviction (untracked or oldest first).
      let retainedBytes = 0;
      for (const entry of Object.values(index.blocks)) {
        retainedBytes += entry.size;
      }

      if (retainedBytes > budget) {
        const evictable = Object.entries(index.blocks)
          .filter(([cid]) => !protectedSet?.has(cid))
          .sort(([cidA, a], [cidB, b]) => {
            const untrackedDiff =
              (a.swarms.length === 0 ? 0 : 1) - (b.swarms.length === 0 ? 0 : 1);
            if (untrackedDiff !== 0) return untrackedDiff;
            if (a.lastAccessedAt !== b.lastAccessedAt) {
              return a.lastAccessedAt - b.lastAccessedAt;
            }
            return cidA < cidB ? -1 : cidA > cidB ? 1 : 0;
          });

        for (const [cid, entry] of evictable) {
          if (retainedBytes <= budget) break;
          const removed = await safeUnlinkBlock(this.blocksDir, cid).catch(
            () => 0,
          );
          delete index.blocks[cid];
          onDisk.delete(cid);
          removedBlocks += 1;
          reclaimedBytes += removed || entry.size;
          retainedBytes = Math.max(0, retainedBytes - entry.size);
        }
      }

      if (Object.keys(index.blocks).length > 0 || removedBlocks > 0) {
        await this.writeIndex(index);
      }

      return {
        removedBlocks,
        reclaimedBytes,
        retainedBlocks: Object.keys(index.blocks).length,
        retainedBytes,
      };
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush().catch(() => {});
  }
}
