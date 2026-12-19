import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import type { GatewayClient, IpfsClient } from "./gateway.js";
import type {
  GatewayGenerationProvider,
  GatewaySourceLease,
} from "./gateway-generation.js";
import { acquireBlock, verifyBlock } from "./dag.js";
import { composeSignals } from "./signals.js";
import { abortError, ContentError } from "./errors.js";
import { markVerifiedClient } from "./verified.js";

const INVENTORY_CONCURRENCY = 24;
const DEFAULT_STALE_PENDING_MS = 15 * 60 * 1000;
const CORRUPT_LOCAL_BLOCK = Symbol("corruptLocalBlock");

function markCorruptLocalBlock<T extends Error>(error: T): T {
  (error as T & { [CORRUPT_LOCAL_BLOCK]?: true })[CORRUPT_LOCAL_BLOCK] = true;
  return error;
}

function isCorruptLocalBlock(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { [CORRUPT_LOCAL_BLOCK]?: true })[CORRUPT_LOCAL_BLOCK] ===
      true
  );
}

function isWindowsLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Immutable verified publications, atomically linked; concurrent processes never see partial bytes. */
export class SharedContent implements GatewayClient {
  private readonly pendingLocal = new Map<string, Promise<Uint8Array>>();
  private readonly pendingBySource = new WeakMap<
    IpfsClient,
    Map<string, Promise<Uint8Array>>
  >();
  private readonly activeReads = new Set<Promise<Uint8Array>>();
  private readonly writes = new Set<Promise<void>>();
  private readonly lifetime = new AbortController();
  private blocksDirVerified = false;
  private closing?: Promise<void>;
  constructor(
    readonly directory: string,
    private readonly source?: IpfsClient,
    private readonly blockBytes = 2 * 1024 * 1024,
    private readonly generationProvider?: GatewayGenerationProvider,
  ) {
    markVerifiedClient(this);
  }
  private pendingMapFor(
    source: IpfsClient | undefined,
  ): Map<string, Promise<Uint8Array>> {
    if (!source) return this.pendingLocal;
    let map = this.pendingBySource.get(source);
    if (!map) {
      map = new Map<string, Promise<Uint8Array>>();
      this.pendingBySource.set(source, map);
    }
    return map;
  }
  private async local(cid: CID): Promise<Uint8Array> {
    const path = join(this.directory, "blocks", cid.toV1().toString());
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Invalid shared content block.");
    if (stat.size > this.blockBytes)
      throw markCorruptLocalBlock(
        new ContentError(
          "capacity_exceeded",
          "Content block capacity exceeded.",
        ),
      );
    const file = await open(path, "r");
    let bytes: Uint8Array;
    try {
      // Bound the allocation even if an external writer changes a published file.
      const buffer = Buffer.alloc(Math.min(stat.size + 1, this.blockBytes + 1));
      let offset = 0;
      while (offset < buffer.length) {
        this.lifetime.signal.throwIfAborted();
        const { bytesRead } = await file.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > this.blockBytes)
        throw markCorruptLocalBlock(
          new ContentError(
            "capacity_exceeded",
            "Content block capacity exceeded.",
          ),
        );
      bytes = buffer.subarray(0, offset);
    } finally {
      await file.close();
    }
    try {
      await verifyBlock(cid, bytes);
    } catch (error) {
      if (error instanceof Error) markCorruptLocalBlock(error);
      throw error;
    }
    return bytes;
  }
  async readLocalBlock(cid: CID, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    try {
      const bytes = await this.local(cid);
      signal.throwIfAborted();
      return bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new ContentError(
        "missing_block",
        `Missing local content block: ${cid.toString()}`,
        { cause: error },
      );
    }
  }
  async inventory(signal: AbortSignal): Promise<Map<string, number>> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const directory = join(this.directory, "blocks");
    const blocks = new Map<string, number>();
    try {
      const metadata = await lstat(directory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink())
        throw new Error("Invalid shared content directory.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return blocks;
      throw error;
    }
    const validNames: string[] = [];
    for (const name of await readdir(directory)) {
      signal.throwIfAborted();
      let cid: CID;
      try {
        cid = CID.parse(name);
      } catch {
        // Unknown files and in-flight publications are not Store-owned blocks.
        continue;
      }
      if (name !== cid.toV1().toString()) continue;
      validNames.push(name);
    }
    let nextIndex = 0;
    const errors: unknown[] = [];
    const worker = async (): Promise<void> => {
      while (errors.length === 0 && nextIndex < validNames.length) {
        const name = validNames[nextIndex++]!;
        try {
          signal.throwIfAborted();
          this.lifetime.signal.throwIfAborted();
          const metadata = await lstat(join(directory, name));
          if (!metadata.isFile() || metadata.isSymbolicLink())
            throw new Error("Invalid shared content block.");
          blocks.set(name, metadata.size);
        } catch (error) {
          errors.push(error);
          return;
        }
      }
    };
    const concurrency = Math.min(INVENTORY_CONCURRENCY, validNames.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (errors.length > 0) throw errors[0];
    signal.throwIfAborted();
    return blocks;
  }
  async removeBlock(key: string, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const directory = join(this.directory, "blocks");
    const path = join(directory, CID.parse(key).toV1().toString());
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new Error("Invalid shared content block.");
    // Rename away first so the live CID path is immediately reusable even if a
    // lockless reader holds an open handle (avoids Windows STATUS_DELETE_PENDING).
    const trash = join(directory, `.gc-trash-${randomUUID()}`);
    await rename(path, trash);
    try {
      await unlink(trash);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && !isWindowsLockError(error)) throw error;
    }
    return metadata.size;
  }
  async cleanupTempFiles(
    signal: AbortSignal,
    maxPendingAgeMs = DEFAULT_STALE_PENDING_MS,
  ): Promise<number> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const directory = join(this.directory, "blocks");
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    const now = Date.now();
    let removed = 0;
    for (const name of entries) {
      signal.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      const isPending = name.startsWith(".pending-");
      if (!isPending && !name.startsWith(".gc-trash-")) continue;
      const entryPath = join(directory, name);
      try {
        const stat = await lstat(entryPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        if (isPending && now - stat.mtimeMs < maxPendingAgeMs) continue;
        await unlink(entryPath);
        removed++;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || isWindowsLockError(error)) continue;
        throw error;
      }
    }
    return removed;
  }
  private async replaceCorruptBlock(
    directory: string,
    temporary: string,
    destination: string,
  ): Promise<void> {
    const stat = await lstat(destination);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Invalid shared content block.");
    try {
      await rename(temporary, destination);
    } catch (error) {
      if (!isWindowsLockError(error)) throw error;
      const trash = join(directory, `.gc-trash-${randomUUID()}`);
      await rename(destination, trash);
      await rename(temporary, destination);
      await unlink(trash).catch(() => {});
    }
  }
  put(
    cid: CID,
    bytes: Uint8Array,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const operation = this.publish(cid, bytes, options, false);
    this.writes.add(operation);
    void operation.finally(() => this.writes.delete(operation)).catch(() => {});
    return operation;
  }
  private putVerified(
    cid: CID,
    bytes: Uint8Array,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const operation = this.publish(cid, bytes, options, true);
    this.writes.add(operation);
    void operation.finally(() => this.writes.delete(operation)).catch(() => {});
    return operation;
  }
  private async ensureBlocksDir(): Promise<string> {
    const directory = join(this.directory, "blocks");
    if (this.blocksDirVerified) {
      try {
        const metadata = await lstat(directory);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
          this.blocksDirVerified = false;
          throw new Error("Invalid shared content directory.");
        }
        return directory;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.blocksDirVerified = false;
      }
    }
    await mkdir(directory, { recursive: true });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error("Invalid shared content directory.");
    this.blocksDirVerified = true;
    return directory;
  }
  private async publish(
    cid: CID,
    bytes: Uint8Array,
    options: { signal?: AbortSignal },
    verified: boolean,
  ): Promise<void> {
    const { signal, dispose } = composeSignals(
      this.lifetime.signal,
      options.signal,
    );
    try {
      signal.throwIfAborted();
      if (bytes.byteLength > this.blockBytes)
        throw new ContentError(
          "capacity_exceeded",
          "Content block capacity exceeded.",
        );
      const snapshot = verified ? bytes : Uint8Array.from(bytes);
      if (!verified) await verifyBlock(cid, snapshot);
      signal.throwIfAborted();
      const directory = await this.ensureBlocksDir();
      let existing = false;
      let corruptExisting = false;
      try {
        await this.local(cid);
        existing = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          // Not present yet.
        } else if (isCorruptLocalBlock(error)) {
          corruptExisting = true;
        } else {
          throw error;
        }
      }
      signal.throwIfAborted();
      if (existing) return;
      const temporary = join(directory, `.pending-${randomUUID()}`);
      const destination = join(directory, cid.toV1().toString());
      let owned = false;
      try {
        const file = await open(temporary, "wx", 0o600);
        owned = true;
        try {
          await file.writeFile(snapshot);
          await file.sync();
        } finally {
          await file.close();
        }
        signal.throwIfAborted();
        if (corruptExisting) {
          await this.replaceCorruptBlock(directory, temporary, destination);
          owned = false;
        } else {
          try {
            await link(temporary, destination);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            try {
              await this.local(cid);
            } catch (verifyError) {
              if (!isCorruptLocalBlock(verifyError)) throw verifyError;
              await this.replaceCorruptBlock(directory, temporary, destination);
              owned = false;
            }
          }
        }
      } finally {
        if (owned) await rm(temporary, { force: true });
      }
    } finally {
      dispose();
    }
  }
  readonly block = {
    get: (
      value: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<Uint8Array> => this.readBlock(value, options),
  };
  async readBlock(
    value: string,
    options: { signal?: AbortSignal } = {},
    source = this.source,
    sourceLease?: {
      readonly generation: number;
      acquire(): GatewaySourceLease;
    },
  ): Promise<Uint8Array> {
    const { signal, dispose } = composeSignals(
      this.lifetime.signal,
      options.signal,
    );
    try {
      signal.throwIfAborted();
      const cid = CID.parse(value),
        key = cid.toV1().toString();
      const provider =
        source === undefined && sourceLease === undefined
          ? this.generationProvider
          : undefined;
      const generation = sourceLease
        ? sourceLease.generation
        : (this.generationProvider?.generation ?? 0);
      const pending = this.pendingMapFor(source);
      const pendingKey = `${String(generation)}:${key}`;
      let operation = pending.get(pendingKey);
      if (!operation) {
        const lease = sourceLease
          ? sourceLease.acquire()
          : provider
            ? provider.acquireLease()
            : undefined;
        const effectiveSource = lease ? lease.client : source;
        operation = (async () => {
          try {
            try {
              return await this.local(cid);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
            if (!effectiveSource)
              throw new ContentError(
                "missing_block",
                `Missing local content block: ${cid.toString()}; configure a content gateway or import complete content.`,
              );
            const bytes = await acquireBlock(effectiveSource, cid, {
              signal: this.lifetime.signal,
              blockBytes: this.blockBytes,
            });
            await this.putVerified(cid, bytes, {
              signal: this.lifetime.signal,
            });
            return Uint8Array.from(bytes);
          } finally {
            lease?.release();
          }
        })();
        pending.set(pendingKey, operation);
        this.activeReads.add(operation);
        void operation
          .finally(() => {
            pending.delete(pendingKey);
            this.activeReads.delete(operation!);
          })
          .catch(() => {});
      }
      let abort = () => {};
      try {
        const bytes = await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            abort = () => {
              reject(abortError(signal));
            };
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
          }),
        ]);
        signal.throwIfAborted();
        return Uint8Array.from(bytes);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } finally {
      dispose();
    }
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.lifetime.abort(new Error("Content client is closed."));
      await Promise.allSettled([...this.activeReads, ...this.writes]);
    })();
    return this.closing;
  }
}
