import type { ChildProcess } from "node:child_process";
import type { IpfsStore } from "@ipab/ipfs-store";
import { openBundle } from "@ipab/bundle";
import { isSwarmRootSchema } from "./swarm-meta.js";
import { CID } from "multiformats/cid";
import { HostError, message, object } from "./errors.js";
import { requestFrame, type BundleInspection, type Reply } from "./context.js";
import {
  CHUNK_BYTES,
  deriveBundle,
  type OutputSpace,
  relativePath,
} from "./space.js";
import type { Ownership } from "./history.js";

class ByteQueue implements AsyncIterable<Uint8Array> {
  private item: { bytes: Uint8Array; consumed: () => void } | undefined;
  private wake: (() => void) | undefined;
  private ended = false;
  private error: Error | undefined;
  async push(bytes: Uint8Array): Promise<void> {
    if (this.ended || this.error || this.item)
      throw new HostError(
        "Output stream is closed or exceeds backpressure capacity.",
      );
    await new Promise<void>((resolve) => {
      this.item = { bytes, consumed: resolve };
      this.wake?.();
    });
    const failure = this.failure();
    if (failure) throw failure;
  }
  end(error?: Error): void {
    this.ended = true;
    this.error = error;
    this.item?.consumed();
    this.wake?.();
  }
  private failure(): Error | undefined {
    return this.error;
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      if (this.error) throw this.error;
      if (this.item) {
        const item = this.item;
        this.item = undefined;
        item.consumed();
        yield item.bytes;
      } else if (this.ended) return;
      else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
  }
}
interface ReadStream {
  iterator: AsyncIterator<Uint8Array>;
  pending: Uint8Array | undefined;
  controller: AbortController;
  pulling: boolean;
}
interface WriteStream {
  queue: ByteQueue;
  task: Promise<string>;
  writing: boolean;
}

export interface ContextConsoleHandlers {
  readonly query: (request: unknown, signal: AbortSignal) => Promise<unknown>;
  readonly refresh: (request: unknown, signal: AbortSignal) => Promise<unknown>;
  readonly closePreview: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly closeCommit: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

export class ContextHandler {
  private readonly reads = new Map<number, ReadStream>();
  private readonly writes = new Map<number, WriteStream>();
  private readonly shallowRoots = new Set<string>();
  private openingReads = 0;
  private sequence = 0;
  private closed = false;
  constructor(
    readonly store: IpfsStore,
    readonly owner: Ownership,
    readonly output: OutputSpace,
    readonly appCid: string,
    readonly resolveBundleReference?: (
      reference: string,
      signal: AbortSignal,
      swarm?: string,
    ) => Promise<Pick<BundleInspection, "cid" | "targetCid" | "swarm">>,
    readonly supportedTypes?: ReadonlySet<string>,
    readonly explorerRead?: (
      request: unknown,
      signal: AbortSignal,
    ) => Promise<unknown>,
    readonly consoleHandlers?: ContextConsoleHandlers,
    readonly reportOpenSession?: (
      report: unknown,
      signal: AbortSignal,
    ) => Promise<void>,
  ) {}
  async cancelRead(id: number, reason: unknown): Promise<void> {
    const stream = this.reads.get(id);
    if (!stream) return;
    stream.controller.abort(reason);
    try {
      await stream.iterator.return?.();
    } finally {
      this.reads.delete(id);
    }
  }
  async handle(
    operation: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) throw new HostError("Context handler is closed.");
    signal.throwIfAborted();
    if (operation === "identity") return this.appCid;
    if (operation === "explorerRead") {
      if (!this.explorerRead)
        throw new HostError(
          "This host does not support local-only Explorer reads.",
        );
      return this.explorerRead(args, signal);
    }
    if (
      operation === "consoleQuery" ||
      operation === "consoleRefresh" ||
      operation === "consoleClosePreview" ||
      operation === "consoleCloseCommit"
    ) {
      if (!this.consoleHandlers)
        throw new HostError(
          "Caller does not hold a System Console host capability grant.",
          1,
          "CONSOLE_FORBIDDEN",
          "execution",
        );
      if (operation === "consoleQuery")
        return this.consoleHandlers.query(args, signal);
      if (operation === "consoleRefresh")
        return this.consoleHandlers.refresh(args, signal);
      if (operation === "consoleClosePreview")
        return this.consoleHandlers.closePreview(args, signal);
      return this.consoleHandlers.closeCommit(args, signal);
    }
    if (operation === "reportOpenSession") {
      if (!this.reportOpenSession) return null;
      await this.reportOpenSession(args, signal);
      return null;
    }
    if (operation === "readBlock") {
      const data = object(args, "block read request");
      if (
        typeof data.cid !== "string" ||
        typeof data.maxBytes !== "number" ||
        !Number.isSafeInteger(data.maxBytes) ||
        data.maxBytes < 1 ||
        data.maxBytes > 65536
      )
        throw new HostError("Block read limit must be 1..65536 bytes.");
      const cid = CID.parse(data.cid);
      if (cid.toV1().toString() !== data.cid)
        throw new HostError("Block reads require an exact canonical CID.");
      const bytes = await this.store.block.get(data.cid, { signal });
      signal.throwIfAborted();
      if (bytes.byteLength > data.maxBytes)
        throw new HostError("Block exceeds the requested read limit.");
      return bytes;
    }
    if (operation === "deriveBundle") {
      const data = object(args, "Bundle derivation request");
      if (typeof data.inputCid !== "string")
        throw new HostError("Bundle derivation requires an exact input CID.");
      return deriveBundle(
        data.inputCid,
        data.replacements,
        this.store,
        this.owner,
        signal,
      );
    }
    if (
      ["beginOpenSession", "submitBundleResult", "cancelOpenSession"].includes(
        operation,
      )
    ) {
      let validSubmission = false;
      try {
        if (operation === "cancelOpenSession") this.output.cancelOpenSession();
        else {
          const data = object(args, "Bundle result request");
          const cid =
            operation === "beginOpenSession" ? data.inputCid : data.cid;
          if (typeof cid !== "string") {
            const error = new HostError("Bundle result requires an exact CID.");
            this.output.fail(error);
            throw error;
          }
          if (operation === "beginOpenSession")
            await this.output.beginOpenSession(
              cid,
              signal,
              this.supportedTypes,
              data.supportedTypes,
            );
          else {
            validSubmission = true;
            await this.output.submitBundleResult(cid, signal);
          }
        }
        signal.throwIfAborted();
        return null;
      } catch (error) {
        if (!validSubmission) this.output.fail(error);
        else if (signal.aborted) this.output.discardBundleResult();
        throw error;
      }
    }
    if (operation === "inspectBundle") {
      const request = object(args, "Bundle inspection request");
      if (
        typeof request.reference !== "string" ||
        !request.reference ||
        request.reference.length > 2048
      )
        throw new HostError(
          "Bundle reference must contain 1..2048 characters.",
        );
      if (
        request.swarm !== undefined &&
        (typeof request.swarm !== "string" || request.swarm.length > 2048)
      )
        throw new HostError("Invalid Bundle inspection Swarm.");
      if (!this.resolveBundleReference)
        throw new HostError(
          "Bundle inspection is unavailable in this context.",
        );
      const resolved = await this.resolveBundleReference(
        request.reference,
        signal,
        request.swarm,
      );
      const shallow = await openBundle(CID.parse(resolved.cid), {
        signal,
        shallow: true,
        resolveCid: (cid, options) =>
          this.store.block.get(cid.toString(), options),
      });
      let bundle = shallow;
      if (isSwarmRootSchema(shallow.schemaKey)) {
        this.shallowRoots.add(resolved.cid);
      } else {
        await this.owner.retain([resolved.targetCid, resolved.cid], signal);
        bundle = await openBundle(CID.parse(resolved.cid), {
          signal,
          resolveCid: (cid, options) =>
            this.store.block.get(cid.toString(), options),
        });
      }
      const result: BundleInspection = {
        ...resolved,
        title: bundle.manifest.title,
        description: bundle.manifest.description,
        entry: bundle.manifest.entry,
        contentType: bundle.schema.type.contentType,
        schemaCid: bundle.schemaKey,
        files: [...bundle.files],
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
        throw new HostError("Bundle inspection exceeds 1 MiB.");
      return result;
    }
    if (operation === "read") {
      if (this.reads.size + this.writes.size + this.openingReads >= 32)
        throw new HostError("Context stream capacity exceeded.");
      const data = object(args, "read request");
      if (typeof data.rootCid !== "string" || typeof data.path !== "string")
        throw new HostError("Invalid read request.");
      const root = CID.parse(data.rootCid).toV1().toString();
      relativePath(data.path);
      this.openingReads++;
      try {
        if (!this.shallowRoots.has(root)) {
          let isV7Root = false;
          try {
            const probe = await openBundle(CID.parse(root), {
              signal,
              shallow: true,
              resolveCid: (cid, options) =>
                this.store.block.get(cid.toString(), options),
            });
            isV7Root = isSwarmRootSchema(probe.schemaKey);
          } catch {
            isV7Root = false;
          }
          if (isV7Root) this.shallowRoots.add(root);
          else await this.owner.retain([root], signal);
        }
        signal.throwIfAborted();
        const directory = await this.store.read(root, { signal });
        signal.throwIfAborted();
        if (directory.type !== "directory")
          throw new HostError("Space root must be a UnixFS directory.");
        const controller = new AbortController();
        const readSignal = AbortSignal.any([signal, controller.signal]);
        let iterator: AsyncIterator<Uint8Array> | undefined;
        try {
          const node = await this.store.read(`${root}/${data.path}`, {
            signal: readSignal,
          });
          readSignal.throwIfAborted();
          if (node.type === "directory")
            throw new HostError("readFile requires a regular UnixFS file.");
          iterator = node.content()[Symbol.asyncIterator]();
          readSignal.throwIfAborted();
          const id = ++this.sequence;
          this.reads.set(id, {
            iterator,
            pending: undefined,
            controller,
            pulling: false,
          });
          return id;
        } catch (error) {
          controller.abort(error);
          await iterator?.return?.();
          throw error;
        }
      } finally {
        this.openingReads--;
      }
    }
    if (operation === "pull" || operation === "readCancel") {
      const id = Number(args);
      const stream = this.reads.get(id);
      if (!stream) throw new HostError("Unknown read stream.");
      if (operation === "readCancel") {
        await this.cancelRead(id, new HostError("Read cancelled."));
        return null;
      }
      if (stream.pulling)
        throw new HostError(
          "Concurrent pulls on one read stream are not supported.",
        );
      stream.pulling = true;
      const abort = () => {
        stream.controller.abort(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        stream.controller.signal.throwIfAborted();
        if (!stream.pending) {
          const result = await stream.iterator.next();
          signal.throwIfAborted();
          stream.controller.signal.throwIfAborted();
          if (result.done) {
            this.reads.delete(id);
            return null;
          }
          signal.throwIfAborted();
          stream.controller.signal.throwIfAborted();
          stream.pending = result.value;
        }
        const result = stream.pending.slice(0, CHUNK_BYTES);
        stream.pending =
          stream.pending.length > CHUNK_BYTES
            ? stream.pending.slice(CHUNK_BYTES)
            : undefined;
        return result;
      } finally {
        stream.pulling = false;
        signal.removeEventListener("abort", abort);
      }
    }
    if (operation === "write") {
      if (this.reads.size + this.writes.size + this.openingReads >= 32)
        throw new HostError("Context stream capacity exceeded.");
      const data = object(args, "write request");
      if (typeof data.path !== "string")
        throw new HostError("Invalid write path.");
      const id = ++this.sequence;
      const queue = new ByteQueue();
      const task = this.output.write(data.path, queue);
      const stream: WriteStream = { queue, task, writing: false };
      this.writes.set(id, stream);
      void task.catch((error: unknown) => {
        queue.end(new HostError(message(error)));
      });
      return id;
    }
    if (
      operation === "chunk" ||
      operation === "end" ||
      operation === "writeCancel"
    ) {
      const data =
        operation === "chunk" ? object(args, "write chunk") : { id: args };
      const id = Number(data.id);
      const stream = this.writes.get(id);
      if (!stream) throw new HostError("Unknown write stream.");
      if (operation === "writeCancel") {
        const error = new HostError(
          "Output write cancelled.",
          1,
          "OUTPUT_CANCELLED",
          "commit",
        );
        this.output.fail(error);
        stream.queue.end(error);
        await stream.task.catch(() => {});
        this.writes.delete(id);
        return null;
      }
      if (stream.writing)
        throw new HostError("Concurrent writes violate stream backpressure.");
      stream.writing = true;
      try {
        if (operation === "end") {
          stream.queue.end();
          const cid = await stream.task;
          this.writes.delete(id);
          return cid;
        }
        if (
          !(data.bytes instanceof Uint8Array) ||
          data.bytes.byteLength > CHUNK_BYTES
        )
          throw new HostError(
            "Write chunk exceeds 65536 bytes or is not bytes.",
          );
        signal.throwIfAborted();
        const cancel = () => {
          stream.queue.end(new HostError("Write cancelled."));
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await stream.queue.push(data.bytes);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        return null;
      } catch (error) {
        this.output.fail(error);
        stream.queue.end(new HostError(message(error)));
        throw error;
      } finally {
        stream.writing = false;
      }
    }
    if (operation === "link") {
      const data = object(args, "link request");
      if (typeof data.path !== "string" || typeof data.rootCid !== "string")
        throw new HostError("Invalid link request.");
      signal.throwIfAborted();
      await this.output.link(data.path, data.rootCid, signal);
      signal.throwIfAborted();
      return null;
    }
    throw new HostError("Unknown context operation.");
  }
  async close(extraTasks: Iterable<Promise<void>> = []): Promise<void> {
    this.closed = true;
    for (const stream of this.writes.values()) {
      const error = new HostError(
        "App exited with unfinished output writes.",
        1,
        "OUTPUT_PENDING",
        "commit",
      );
      this.output.fail(error);
      stream.queue.end(error);
    }
    for (const stream of this.reads.values())
      stream.controller.abort(new HostError("App finished."));
    await Promise.allSettled([
      ...extraTasks,
      ...[...this.writes.values()].map((stream) => stream.task),
    ]);
    await Promise.all(
      [...this.reads.values()].map(async (stream) => {
        await stream.iterator.return?.();
      }),
    );
    this.reads.clear();
    this.writes.clear();
  }
}

export class ContextServer {
  private readonly requests = new Map<number, AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly handler: ContextHandler;
  private closed = false;
  constructor(
    readonly child: ChildProcess,
    readonly store: IpfsStore,
    readonly owner: Ownership,
    readonly output: OutputSpace,
    readonly fatal: (error: Error) => void,
    readonly appCid: string,
    readonly resolveBundleReference?: (
      reference: string,
      signal: AbortSignal,
      swarm?: string,
    ) => Promise<Pick<BundleInspection, "cid" | "targetCid" | "swarm">>,
    readonly supportedTypes?: ReadonlySet<string>,
  ) {
    this.handler = new ContextHandler(
      store,
      owner,
      output,
      appCid,
      resolveBundleReference,
      supportedTypes,
    );
    child.on("message", this.receive);
  }
  private reply(frame: Reply): void {
    if (this.child.connected)
      this.child.send(frame, (error) => {
        if (error && !this.closed) this.fatal(error);
      });
  }
  private receive = (frame: unknown): void => {
    if (!requestFrame(frame)) {
      this.fatal(new HostError("Invalid IPAB context frame."));
      return;
    }
    if (this.closed) {
      this.reply({
        version: 1,
        id: frame.id,
        error: "Context server is closed.",
      });
      return;
    }
    if (frame.operation === "cancel") {
      this.requests
        .get(Number(frame.args))
        ?.abort(new HostError("Context operation cancelled."));
      return;
    }
    if (this.requests.size >= 32 || this.requests.has(frame.id)) {
      this.fatal(
        new HostError("Context request capacity or identity violation."),
      );
      return;
    }
    const controller = new AbortController();
    this.requests.set(frame.id, controller);
    const task = this.handler
      .handle(frame.operation, frame.args, controller.signal)
      .then(async (result) => {
        if (controller.signal.aborted) {
          if (frame.operation === "read")
            await this.handler.cancelRead(
              Number(result),
              controller.signal.reason,
            );
          if (
            ["link", "beginOpenSession", "cancelOpenSession"].includes(
              frame.operation,
            )
          )
            this.output.fail(controller.signal.reason);
          if (frame.operation === "submitBundleResult")
            this.output.discardBundleResult();
          controller.signal.throwIfAborted();
        }
        return result;
      })
      .then(
        (result) => {
          this.reply({ version: 1, id: frame.id, result });
        },
        (error: unknown) => {
          this.reply({ version: 1, id: frame.id, error: message(error) });
        },
      )
      .finally(() => {
        this.requests.delete(frame.id);
        this.tasks.delete(task);
      });
    this.tasks.add(task);
  };
  async close(): Promise<void> {
    this.closed = true;
    this.child.off("message", this.receive);
    for (const request of this.requests.values())
      request.abort(new HostError("App finished."));
    await this.handler.close(this.tasks);
  }
}
