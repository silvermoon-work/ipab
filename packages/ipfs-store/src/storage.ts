import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import type { GatewayClient, IpfsClient } from "./gateway.js";
import { acquireBlock, verifyBlock } from "./dag.js";
import { abortError, ContentError } from "./errors.js";
import { markVerifiedClient } from "./verified.js";

const INVENTORY_CONCURRENCY = 24;

/** Immutable verified publications, atomically linked; concurrent processes never see partial bytes. */
export class SharedContent implements GatewayClient {
  private readonly pending = new Map<string, Promise<Uint8Array>>();
  private readonly writes = new Set<Promise<void>>();
  private readonly lifetime = new AbortController();
  private blocksDirVerified = false;
  private closing?: Promise<void>;
  constructor(
    readonly directory: string,
    private readonly source?: IpfsClient,
    private readonly blockBytes = 2 * 1024 * 1024,
  ) {
    markVerifiedClient(this);
  }
  private async local(cid: CID): Promise<Uint8Array> {
    const path = join(this.directory, "blocks", cid.toV1().toString());
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Invalid shared content block.");
    if (stat.size > this.blockBytes)
      throw new ContentError(
        "capacity_exceeded",
        "Content block capacity exceeded.",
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
        throw new ContentError(
          "capacity_exceeded",
          "Content block capacity exceeded.",
        );
      bytes = buffer.subarray(0, offset);
    } finally {
      await file.close();
    }
    await verifyBlock(cid, bytes);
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
    const path = join(
      this.directory,
      "blocks",
      CID.parse(key).toV1().toString(),
    );
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new Error("Invalid shared content block.");
    await unlink(path);
    return metadata.size;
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
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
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
    try {
      await this.local(cid);
      existing = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
      try {
        await link(temporary, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await this.local(cid);
      }
    } finally {
      if (owned) await rm(temporary, { force: true });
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
  ): Promise<Uint8Array> {
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    signal.throwIfAborted();
    const cid = CID.parse(value),
      key = cid.toV1().toString();
    let operation = this.pending.get(key);
    if (!operation) {
      operation = (async () => {
        try {
          return await this.local(cid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (!source)
          throw new ContentError(
            "missing_block",
            `Missing local content block: ${cid.toString()}; configure a content gateway or import complete content.`,
          );
        const bytes = await acquireBlock(source, cid, {
          signal: this.lifetime.signal,
          blockBytes: this.blockBytes,
        });
        await this.putVerified(cid, bytes, { signal: this.lifetime.signal });
        return Uint8Array.from(bytes);
      })();
      this.pending.set(key, operation);
      void operation.finally(() => this.pending.delete(key)).catch(() => {});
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
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.lifetime.abort(new Error("Content client is closed."));
      await Promise.allSettled([...this.pending.values(), ...this.writes]);
    })();
    return this.closing;
  }
}
