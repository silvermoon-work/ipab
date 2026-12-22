import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { hasShutdownNegotiation } from "@ipab/app-sdk";
import {
  IPAB_ABI_VERSION,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
} from "@ipab/app-protocol";
import {
  isShutdownResponseFrame,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  createContext,
  requestFrame,
  type Port,
  type Reply,
  type Request,
} from "../src/context.js";
import { ContextServer } from "../src/ipc.js";
import { Ownership } from "../src/history.js";
import { appSchemaCid, bytes, CHUNK_BYTES, OutputSpace } from "../src/space.js";
import { State } from "../src/state.js";
import { fixture, importFiles } from "./helpers.js";

it.each(["context", "state"])(
  "loads the %s entry point without host Bundle or Store modules",
  { tags: ["release-e2e"] },
  async (entry) => {
    const source = `
import { registerHooks } from 'node:module';
registerHooks({resolve(specifier, context, next) {
  if (['./space.js', './store.js', '@helia/unixfs', '@ipab/bundle', '@ipab/ipfs-store'].includes(specifier))
    throw new Error('Light entry point loaded host module: ' + specifier);
  return next(specifier, context);
}});
const module = await import(${JSON.stringify(new URL(`../dist/${entry}.js`, import.meta.url).href)});
${entry === "context" ? "const client = module.createContext({send() {}, on() {}, off() {}}); client.close();" : ""}
console.log('light-entry');
`;
    const result = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", source],
      { windowsHide: true },
    );
    expect(result.stdout.trim()).toBe("light-entry");
  },
);

class Transport extends EventEmitter {
  connected = true;
  readonly client = new EventEmitter();
  readonly ref = vi.fn();
  readonly unref = vi.fn();
  failSend: Error | null = null;
  send(frame: Reply, callback: (error: Error | null) => void): void {
    queueMicrotask(() => {
      this.client.emit("message", frame);
      callback(this.failSend);
    });
  }
  port(): Port {
    return {
      send: (frame, callback) => {
        queueMicrotask(() => {
          this.emit("message", frame);
          callback(null);
        });
      },
      on: (event, listener) => {
        this.client.on(event, listener);
      },
      off: (event, listener) => {
        this.client.off(event, listener);
      },
      ref: this.ref,
      unref: this.unref,
    };
  }
}

describe(
  "bounded IPC streams on real writable Store",
  { tags: ["release-e2e"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;
    let state: State;
    let owner: Ownership;
    let output: OutputSpace;
    let transport: Transport;
    let server: ContextServer;
    let client: ReturnType<typeof createContext>;
    let fatal: ReturnType<typeof vi.fn<(error: Error) => void>>;
    beforeEach(async () => {
      work = await fixture();
      state = new State(work.stateDir);
      owner = await Ownership.create(state, work.store, "ipc", "ipc-stage");
      output = new OutputSpace(work.store, owner, "ipc-stage");
      transport = new Transport();
      fatal = vi.fn();
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid: appSchemaCid.toString(),
      });
      client = createContext(transport.port());
    });
    afterEach(async () => {
      client.close();
      await server.close();
      await owner.release();
      state.close();
      await work.cleanup();
      vi.restoreAllMocks();
    });

    async function raw(
      transport: Transport,
      id: number,
      operation: string,
      args: unknown,
    ): Promise<Reply> {
      return new Promise((resolve) => {
        const listener = (reply: Reply) => {
          if (reply.id === id) {
            transport.client.off("message", listener);
            resolve(reply);
          }
        };
        transport.client.on("message", listener);
        transport.emit("message", {
          version: 1,
          kind: "rpc.request",
          id,
          operation,
          args,
        } satisfies Request);
      });
    }

    it("rejects removed mutable-local-pin lookup over IPC", async () => {
      const invalid = await raw(transport, 900, "resolvePin", "check");
      expect(invalid.error).toContain("Unknown");
      expect(client.context).not.toHaveProperty("resolvePin");
    });
    it("reads exact blocks with cancellation and enforced IPC byte limits", async () => {
      const source = await importFiles(work.store, {
        "entry.txt": "Block read",
      });
      const expected = await work.store.block.get(source);
      expect(await client.context.readBlock(source)).toEqual(expected);
      await expect(
        client.context.readBlock(source, { maxBytes: 1 }),
      ).rejects.toThrow("read limit");
      await expect(
        client.context.readBlock(source, { maxBytes: 65537 }),
      ).rejects.toThrow("1..65536");
      expect(
        (
          await raw(transport, 902, "readBlock", {
            cid: source,
            maxBytes: 65537,
          })
        ).error,
      ).toContain("1..65536");
      await expect(
        client.context.readBlock(source, { signal: AbortSignal.abort() }),
      ).rejects.toThrow();
    });
    it("inspects a resolved Bundle through IPC and retains its exact content", async () => {
      const source = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Issue",
          entry: "issue.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/markdown" }),
        "issue.md": "# Issue",
        "notes/detail.md": "# Detail",
      });
      await server.close();
      const resolve = vi.fn((reference: string, signal: AbortSignal) => {
        signal.throwIfAborted();
        if (reference !== "ipab:///issues/test")
          throw new Error("Unknown reference");
        return Promise.resolve({
          targetCid: source,
          cid: source,
          swarm: "https://example.test/v1/scope/config",
        });
      });
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid: appSchemaCid.toString(),
        resolveBundleReference: resolve,
      });
      const result = await client.context.inspectBundle("ipab:///issues/test");
      expect(result).toMatchObject({
        cid: source,
        targetCid: source,
        title: "Issue",
        entry: "issue.md",
        contentType: "text/markdown",
        files: [
          ".bundle-type.yaml",
          ".bundle.yaml",
          "issue.md",
          "notes/detail.md",
        ],
      });
      expect(resolve).toHaveBeenCalledOnce();
      expect(
        await new Response(
          await client.context.readFile(result.cid, "notes/detail.md"),
        ).text(),
      ).toBe("# Detail");
      await expect(client.context.inspectBundle("")).rejects.toThrow("1..2048");
      await expect(client.context.inspectBundle("missing")).rejects.toThrow(
        "Unknown reference",
      );
    });
    it("derives validated checkpoints, preserves untouched CIDs, and submits the exact root over IPC", async () => {
      const source = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Note",
          entry: "note.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/markdown" }),
        "note.md": "# Before",
        "assets/untouched.bin": new Uint8Array(CHUNK_BYTES * 2).fill(17),
      });
      await client.context.beginOpenSession(source);
      const derived = await client.context.deriveBundle(source, {
        "note.md": new TextEncoder().encode("# After"),
      });
      expect(derived).not.toBe(source);
      expect(
        (
          await work.store.read(`${derived}/assets/untouched.bin`)
        ).cid.toString(),
      ).toBe(
        (
          await work.store.read(`${source}/assets/untouched.bin`)
        ).cid.toString(),
      );
      expect(
        await new Response(
          await client.context.readFile(derived, "note.md"),
        ).text(),
      ).toBe("# After");
      expect(state.hold(owner.owner)?.roots).toContain(derived);
      expect(
        state.holds().filter((hold) => hold.owner.includes(":derive:")),
      ).toEqual([]);
      await work.store.gc();
      await expect(work.store.read(derived)).resolves.toMatchObject({
        type: "directory",
      });
      await client.context.submitBundleResult(derived);
      await client.context.submitBundleResult(derived);
      expect(await output.finalize()).toBe(derived);
      await owner.release();
      await work.store.gc();
      const fresh = new IpfsStore(work.store.configuration);
      try {
        await expect(fresh.block.get(derived)).rejects.toThrow();
      } finally {
        await fresh.close();
      }
    }, 20000);
    it("rejects unsafe, invalid, and type-changing derivations without destroying the active session", async () => {
      const source = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "JSON",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({
          contentType: "application/json",
          schema: { type: "object" },
        }),
        "data.json": "{}",
      });
      await client.context.beginOpenSession(source);
      await expect(
        client.context.deriveBundle(source, { "../outside": new Uint8Array() }),
      ).rejects.toThrow("Unsafe");
      await expect(
        client.context.deriveBundle(source, {
          "data.json": new TextEncoder().encode("not json"),
        }),
      ).rejects.toThrow();
      await expect(
        client.context.deriveBundle(source, {
          ".bundle-type.yaml": new TextEncoder().encode(
            '{"contentType":"text/plain"}',
          ),
        }),
      ).rejects.toThrow("exact type CID");
      expect(
        (
          await raw(transport, 900, "deriveBundle", {
            inputCid: source,
            replacements: { "data.json": [1, 2] },
          })
        ).error,
      ).toContain("byte arrays");
      await client.context.submitBundleResult(source);
      expect(await output.finalize()).toBe(source);
      expect(
        state.holds().filter((hold) => hold.owner.includes(":derive:")),
      ).toEqual([]);
    }, 20000);
    it("cleans failed or cancelled checkpoint imports without changing the last valid Bundle", async () => {
      const source = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Note",
          entry: "note.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/markdown" }),
        "note.md": "# Original",
      });
      await client.context.beginOpenSession(source);
      const stage = vi
        .spyOn(work.store, "stageBlock")
        .mockRejectedValueOnce(new Error("save denied"));
      await expect(
        client.context.deriveBundle(source, {
          "note.md": new TextEncoder().encode("# Save"),
        }),
      ).rejects.toThrow("save denied");
      stage.mockRestore();
      const controller = new AbortController();
      const write = work.store.stageBlock.bind(work.store);
      const cancelling = vi
        .spyOn(work.store, "stageBlock")
        .mockImplementation(async (...args) => {
          await write(...args);
          controller.abort();
        });
      await expect(
        client.context.deriveBundle(
          source,
          { "note.md": new TextEncoder().encode("# Cancel") },
          { signal: controller.signal },
        ),
      ).rejects.toThrow();
      cancelling.mockRestore();
      expect(
        state.holds().filter((hold) => hold.owner.includes(":derive:")),
      ).toEqual([]);
      const retain = vi
        .spyOn(owner, "retain")
        .mockRejectedValueOnce(new Error("temporary retention failure"));
      await expect(client.context.submitBundleResult(source)).rejects.toThrow(
        "temporary retention failure",
      );
      await expect(output.finalize()).rejects.toMatchObject({
        code: "CANCELLED",
      });
      retain.mockRestore();
      await client.context.submitBundleResult(source);
      expect(await output.finalize()).toBe(source);
    }, 20000);
    it("does not turn an unsubmitted or explicitly cancelled Open session into an empty output directory", async () => {
      const source = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Note",
          entry: "note.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/markdown" }),
        "note.md": "# Note",
      });
      await client.context.beginOpenSession(source);
      await expect(output.finalize()).rejects.toMatchObject({
        code: "CANCELLED",
      });
      await client.context.cancelOpenSession();
      await expect(client.context.submitBundleResult(source)).rejects.toThrow(
        "cancelled",
      );
      await expect(output.finalize()).rejects.toMatchObject({
        code: "CANCELLED",
      });
    });
    it("rejects non-Bundles and mixing explicit results with ordinary output", async () => {
      const source = await importFiles(work.store, {
        "file.txt": "not a Bundle",
      });
      await expect(client.context.submitBundleResult(source)).rejects.toThrow();
      await expect(output.finalize()).rejects.toThrow();
    });

    it("supports read backpressure, streamed writes and UnixFS links without Bundle validation", async () => {
      expect(() => client.context.appCid).toThrow("not initialized");
      await client.initialize();
      expect(client.context.appCid).toBe(appSchemaCid.toString());
      const source = await importFiles(work.store, {
        "nested/file": new Uint8Array(CHUNK_BYTES * 3).fill(3),
      });
      const file = (
        await work.store.read(`${source}/nested/file`)
      ).cid.toString();
      const stream = await client.context.readFile(source, "nested/file");
      const cid = await client.context.output.writeFile("copy", stream);
      expect(cid).toBe(file);
      await client.context.output.link("tree", source);
      await client.context.output.link("file", file);
      const root = await output.finalize();
      expect((await work.store.read(`${root}/copy`)).cid.toString()).toBe(file);
      expect((await work.store.read(`${root}/tree`)).cid.toString()).toBe(
        source,
      );
      expect(fatal).not.toHaveBeenCalled();
      expect(transport.ref).toHaveBeenCalled();
      expect(transport.unref).toHaveBeenCalled();
    }, 20000);

    it("read cancel and explicit signals close resources; reads cannot escape the directory-relative Space", async () => {
      const source = await importFiles(work.store, { "dir/file": "value" });
      await expect(
        client.context.readFile(source, "../outside"),
      ).rejects.toThrow("Unsafe");
      await expect(client.context.readFile(source, "dir")).rejects.toThrow(
        "regular UnixFS file",
      );
      const file = (await work.store.read(`${source}/dir/file`)).cid.toString();
      await expect(client.context.readFile(file, "file")).rejects.toThrow(
        "Space root",
      );
      await expect(
        client.context.readFile(source, "missing"),
      ).rejects.toThrow();
      const stream = await client.context.readFile(source, "dir/file");
      await stream.cancel();
      const controller = new AbortController();
      const cancelled = await client.context.readFile(source, "dir/file", {
        signal: controller.signal,
      });
      controller.abort();
      await expect(bytes(cancelled, 100)).rejects.toThrow();
      const early = new AbortController();
      early.abort(new Error("early abort"));
      await expect(
        client.context.readFile(source, "dir/file", { signal: early.signal }),
      ).rejects.toThrow("early abort");
    });

    it.each(["read", "link"] as const)(
      "cancels an in-flight %s request before it can publish a result",
      async (operation) => {
        const source = await importFiles(work.store, { file: "value" });
        const file = (await work.store.read(`${source}/file`)).cid.toString();
        const target = operation === "read" ? `${source}/file` : file;
        let entered!: () => void;
        let resume!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const original = work.store.read.bind(work.store);
        vi.spyOn(work.store, "read").mockImplementation(
          async (cid, options) => {
            if (cid.toString() === target) {
              entered();
              await gate;
              options?.signal?.throwIfAborted();
            }
            return original(cid, options);
          },
        );
        const controller = new AbortController();
        const request =
          operation === "read"
            ? client.context.readFile(source, "file", {
                signal: controller.signal,
              })
            : client.context.output.link("linked", file, {
                signal: controller.signal,
              });
        const cancelled = expect(request).rejects.toThrow("cancelled");
        await started;
        controller.abort(new Error("cancelled"));
        resume();
        await cancelled;
      },
    );

    it.each(["read", "link"] as const)(
      "close aborts a pending %s open even if the backend returns after cancellation",
      async (operation) => {
        const source = await importFiles(work.store, { file: "value" });
        const file = (await work.store.read(`${source}/file`)).cid.toString();
        const target = operation === "read" ? `${source}/file` : file;
        let entered!: () => void;
        let resume!: () => void;
        let requestSignal: AbortSignal | undefined;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const original = work.store.read.bind(work.store);
        vi.spyOn(work.store, "read").mockImplementation(
          async (cid, options) => {
            const node = await original(cid, options);
            if (cid.toString() === target) {
              requestSignal = options?.signal;
              entered();
              await gate;
            }
            return node;
          },
        );
        const stage = vi.spyOn(work.store, "stageBlock");
        const request =
          operation === "read"
            ? client.context.readFile(source, "file")
            : client.context.output.link("linked", file);
        const rejected = expect(request).rejects.toThrow("App finished");
        await started;
        const closing = server.close();
        expect(requestSignal?.aborted).toBe(true);
        resume();
        await rejected;
        await closing;
        expect(stage).not.toHaveBeenCalled();
        if (operation === "link")
          await expect(output.finalize()).rejects.toThrow("App finished");
      },
    );

    it("link cancellation reaches staged blocks and prevents final path publication", async () => {
      const source = await importFiles(work.store, { file: "value" });
      const file = (await work.store.read(`${source}/file`)).cid.toString();
      let entered!: () => void;
      let resume!: () => void;
      let stageSignal: AbortSignal | undefined;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const original = work.store.stageBlock.bind(work.store);
      vi.spyOn(work.store, "stageBlock").mockImplementation(
        async (session, cid, block, options) => {
          if (session === output.session) {
            stageSignal = options?.signal;
            entered();
            await gate;
          }
          await original(session, cid, block, options);
        },
      );
      const controller = new AbortController();
      const request = client.context.output.link("linked", file, {
        signal: controller.signal,
      });
      const rejected = expect(request).rejects.toThrow("cancelled");
      await started;
      controller.abort(new Error("cancelled"));
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve);
      });
      expect(stageSignal?.aborted).toBe(true);
      resume();
      await rejected;
      await expect(output.finalize()).rejects.toThrow("cancelled");
    });

    it("an abort between the read reply and stream exposure releases the opened stream", async () => {
      const source = await importFiles(work.store, { file: "value" });
      const controller = new AbortController();
      const original = work.store.read.bind(work.store);
      let lifetimeSignal: AbortSignal | undefined;
      vi.spyOn(work.store, "read").mockImplementation(async (cid, options) => {
        if (cid.toString() === `${source}/file`)
          lifetimeSignal = options?.signal;
        return original(cid, options);
      });
      transport.client.once("message", () => {
        controller.abort(new Error("late cancellation"));
      });
      await expect(
        client.context.readFile(source, "file", { signal: controller.signal }),
      ).rejects.toThrow("late cancellation");
      expect(lifetimeSignal?.aborted).toBe(true);
    });

    it.each(["complete", "cancel"] as const)(
      "reserves pending read slots with one existing stream and 32 requests (%s)",
      async (outcome) => {
        const source = await importFiles(work.store, { file: "value" });
        const existing = await client.context.readFile(source, "file");
        let entered = 0;
        let ready!: () => void;
        let resume!: () => void;
        const started = new Promise<void>((resolve) => {
          ready = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const original = work.store.read.bind(work.store);
        vi.spyOn(work.store, "read").mockImplementation(
          async (cid, options) => {
            const node = await original(cid, options);
            if (cid.toString() === `${source}/file`) {
              if (++entered === 31) ready();
              await gate;
            }
            return node;
          },
        );
        const controller = new AbortController();
        const finished = Promise.allSettled(
          Array.from({ length: 32 }, () =>
            client.context.readFile(source, "file", {
              signal: controller.signal,
            }),
          ),
        );
        await started;
        await expect(
          client.context.output.writeFile(
            "over-quota",
            ReadableStream.from([]),
          ),
        ).rejects.toThrow("capacity");
        if (outcome === "cancel") controller.abort(new Error("cancelled"));
        resume();
        const results = await finished;
        expect(
          results.filter((result) => result.status === "fulfilled"),
        ).toHaveLength(outcome === "complete" ? 31 : 0);
        expect(
          results.some(
            (result) =>
              result.status === "rejected" &&
              result.reason instanceof Error &&
              result.reason.message.includes("capacity"),
          ),
        ).toBe(true);
        for (const result of results)
          if (result.status === "fulfilled") await result.value.cancel();
        const reused = await Promise.all(
          Array.from({ length: 31 }, () =>
            client.context.readFile(source, "file"),
          ),
        );
        for (const stream of reused) await stream.cancel();
        await existing.cancel();
      },
      10000,
    );

    it("source errors, write cancellation and invalid byte chunks poison final output even if caught", async () => {
      const controller = new AbortController();
      const writing = client.context.output.writeFile(
        "cancelled",
        new ReadableStream<Uint8Array>({
          start() {
            setTimeout(() => {
              controller.abort(new Error("cancelled"));
            }, 10);
          },
        }),
        { signal: controller.signal },
      );
      await expect(writing).rejects.toThrow();
      await expect(output.finalize()).rejects.toThrow();
      await expect(
        client.context.output.writeFile(
          "bad-bytes",
          ReadableStream.from([
            "not bytes",
          ]) as unknown as ReadableStream<Uint8Array>,
        ),
      ).rejects.toThrow("must contain bytes");
      await expect(
        client.context.output.link("bad-link", appSchemaCid.toString()),
      ).rejects.toThrow();
    });

    it("rejects malformed requests and enforces stream credits without faking success", async () => {
      expect(requestFrame(null)).toBe(false);
      expect(requestFrame({ version: 2, id: 1, operation: "read" })).toBe(
        false,
      );
      transport.emit("message", {});
      expect(fatal).toHaveBeenCalledWith(expect.any(Error));
      let sequence = 500;
      for (const [operation, args] of [
        ["unknown", {}],
        ["read", null],
        ["read", { rootCid: 1, path: "file" }],
        ["write", { path: 1 }],
        ["link", { path: 1 }],
        ["pull", 987],
        ["end", 987],
      ] as const)
        expect(
          (await raw(transport, sequence++, operation, args)).error,
        ).toBeDefined();
    });

    it("raw protocol honors errors, cancellation and per-stream sequential writes", async () => {
      const begin = await raw(transport, 1000, "write", { path: "raw-file" });
      const id = begin.result as number;
      expect(
        (
          await raw(transport, 1001, "chunk", {
            id,
            bytes: new Uint8Array([5]),
          })
        ).error,
      ).toBeUndefined();
      const result = await raw(transport, 1002, "end", id);
      expect(typeof result.result).toBe("string");
      expect((await raw(transport, 1003, "writeCancel", id)).error).toContain(
        "Unknown",
      );
      const other = await raw(transport, 1004, "write", { path: "cancelled" });
      expect(
        (await raw(transport, 1005, "writeCancel", other.result)).error,
      ).toBeUndefined();
      const large = await raw(transport, 1006, "write", { path: "oversize" });
      expect(
        (
          await raw(transport, 1007, "chunk", {
            id: large.result,
            bytes: new Uint8Array(CHUNK_BYTES + 1),
          })
        ).error,
      ).toContain("65536");
      await raw(transport, 1008, "writeCancel", large.result);
      transport.emit("message", {
        version: 1,
        id: 1009,
        operation: "cancel",
        args: 9999,
      });
      await expect(output.finalize()).rejects.toThrow();
    });

    it("bounded concurrent requests, transport failure and disconnect reject waiting clients", async () => {
      const replies = new EventEmitter();
      const waiters: Request[] = [];
      const port: Port = {
        send(frame, callback) {
          waiters.push(frame as Request);
          callback(null);
        },
        on(event, listener) {
          replies.on(event, listener);
        },
        off(event, listener) {
          replies.off(event, listener);
        },
      };
      const remote = createContext(port);
      const waiting = Array.from({ length: 32 }, () =>
        remote.context.output
          .link("file", appSchemaCid.toString())
          .catch((error) => error as Error),
      );
      await expect(
        remote.context.output.link("file", appSchemaCid.toString()),
      ).rejects.toThrow("capacity");
      replies.emit("message", null);
      replies.emit("message", { version: 2, id: 1 });
      replies.emit("message", { version: 1, id: 9999, result: null });
      replies.emit("disconnect");
      expect(
        (await Promise.all(waiting)).every((error) => error instanceof Error),
      ).toBe(true);
      const broken = createContext({
        ...port,
        send(_frame, callback) {
          callback(new Error("transport broken"));
        },
      });
      await expect(
        broken.context.output.link("file", appSchemaCid.toString()),
      ).rejects.toThrow("transport broken");
      broken.close();
      const invalid = createContext({
        ...port,
        send(frame, callback) {
          callback(null);
          if ("id" in frame)
            replies.emit("message", {
              version: 1,
              kind: "rpc.reply",
              id: frame.id,
              result: null,
            });
        },
      });
      await expect(invalid.initialize()).rejects.toThrow("Invalid IPAB");
      invalid.close();
      const aborting = createContext(port);
      const abort = new AbortController();
      const pending = aborting.context.output
        .link("file", appSchemaCid.toString(), { signal: abort.signal })
        .catch((error) => error as Error);
      abort.abort();
      expect(waiters.at(-1)?.operation).toBe("cancel");
      aborting.close();
      expect(await pending).toBeInstanceOf(Error);
    });

    it("close rejects unfinished output and send errors are diagnostics, not stdout RPC", async () => {
      const begin = await raw(transport, 2000, "write", { path: "unfinished" });
      expect(typeof begin.result).toBe("number");
      await server.close();
      await expect(output.finalize()).rejects.toThrow("unfinished");
      transport.failSend = new Error("failed reply");
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid: appSchemaCid.toString(),
      });
      await raw(transport, 2001, "unknown", {});
      expect(fatal).toHaveBeenCalledWith(
        expect.objectContaining({ message: "failed reply" }),
      );
      transport.connected = false;
      transport.emit("message", {
        version: 1,
        id: 2002,
        operation: "unknown",
        args: {},
      });
      await server.close();
    });

    it("rejects invalid IPC inspectBundle, deriveBundle, submitBundleResult, and post-close frames", async () => {
      expect(
        (
          await raw(transport, 3001, "inspectBundle", {
            reference: "demo",
            swarm: 123,
          })
        ).error,
      ).toContain("Invalid Bundle inspection Swarm");
      expect(
        (
          await raw(transport, 3002, "inspectBundle", {
            reference: "demo",
            swarm: "x".repeat(2049),
          })
        ).error,
      ).toContain("Invalid Bundle inspection Swarm");
      expect(
        (await raw(transport, 3003, "inspectBundle", { reference: "demo" }))
          .error,
      ).toContain("unavailable in this context");
      expect(
        (
          await raw(transport, 3004, "deriveBundle", {
            inputCid: 42,
            replacements: {},
          })
        ).error,
      ).toBeDefined();
      expect(
        (
          await raw(transport, 3007, "deriveBundle", {
            inputCid:
              "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
            replacements: {},
            removals: ["ok.txt", 123],
          })
        ).error,
      ).toContain("array of strings");
      expect(
        (await raw(transport, 3005, "submitBundleResult", 42)).error,
      ).toBeDefined();
      expect(
        (
          await raw(transport, 3006, "beginOpenSession", {
            cid: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
          })
        ).error,
      ).toBeDefined();

      // OutputSpace edge cases: unsupported link codec, submitBundleResult after output write
      const cborCid = appSchemaCid.toString();
      await expect(
        client.context.output.link("cbor-link", cborCid),
      ).rejects.toThrow();
      const s = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Mix",
          entry: "a.txt",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/plain" }),
        "a.txt": "hi",
      });
      await client.context.output.writeFile(
        "written.txt",
        ReadableStream.from([new TextEncoder().encode("x")]),
      );
      await expect(client.context.submitBundleResult(s)).rejects.toThrow();
    });
  },
);

describe(
  "Layer 0 graceful shutdown negotiation in child context (TC-03..TC-05)",
  { tags: ["unit", "mock"] },
  () => {
    function createMockShutdownHarness(options?: {
      readonly holdShutdownResponseCallbacks?: boolean;
    }) {
      const inbound = new EventEmitter();
      const ref = vi.fn();
      const unref = vi.fn();
      const handshakeArgs: unknown[] = [];
      const shutdownResponses: ShutdownResponseFrame[] = [];
      const heldResponseCallbacks: Array<() => void> = [];
      let holdCallbacks = options?.holdShutdownResponseCallbacks ?? false;

      const port: Port = {
        send(frame, callback) {
          if ("operation" in frame && frame.operation === "handshake") {
            handshakeArgs.push(frame.args);
            queueMicrotask(() => {
              inbound.emit("message", {
                version: 1,
                kind: "rpc.reply",
                id: frame.id,
                result: {
                  abiVersion: IPAB_ABI_VERSION,
                  appCid: appSchemaCid.toString(),
                  capabilities: [
                    "vfs",
                    "output",
                    "channels",
                    IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
                  ],
                },
              } satisfies Reply);
              callback(null);
            });
            return;
          }
          if (isShutdownResponseFrame(frame)) {
            shutdownResponses.push(frame);
            if (holdCallbacks) {
              heldResponseCallbacks.push(() => {
                callback(null);
              });
            } else {
              queueMicrotask(() => {
                callback(null);
              });
            }
            return;
          }
          queueMicrotask(() => {
            callback(null);
          });
        },
        on(event, listener) {
          inbound.on(event, listener);
        },
        off(event, listener) {
          inbound.off(event, listener);
        },
        ref,
        unref,
      };

      const client = createContext(port);

      return {
        client,
        inbound,
        ref,
        unref,
        handshakeArgs,
        shutdownResponses,
        heldResponseCallbacks,
        setHoldCallbacks(value: boolean) {
          holdCallbacks = value;
        },
        flushResponseCallbacks() {
          const pending = heldResponseCallbacks.splice(
            0,
            heldResponseCallbacks.length,
          );
          for (const done of pending) done();
        },
        emitRequest(
          requestId: string,
          overrides?: Partial<ShutdownRequestFrame>,
        ) {
          const frame: ShutdownRequestFrame = {
            version: 1,
            kind: "lifecycle.shutdown.request",
            requestId,
            reason: "user_close",
            graceMs: 5000,
            requestedAt: "2026-12-14T15:00:00.000Z",
            ...overrides,
          };
          inbound.emit("message", frame);
        },
        emitCancel(requestId: string) {
          const frame: ShutdownCancelFrame = {
            version: 1,
            kind: "lifecycle.shutdown.cancel",
            requestId,
          };
          inbound.emit("message", frame);
        },
      };
    }

    it("TC-03: replies unhandled immediately when no handlers are registered and guards duplicate/concurrent requestIds", async () => {
      const harness = createMockShutdownHarness();
      try {
        await harness.client.initialize();

        expect(harness.handshakeArgs).toEqual([
          {
            clientAbiVersion: IPAB_ABI_VERSION,
            clientCapabilities: [IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY],
          },
        ]);
        expect(hasShutdownNegotiation(harness.client.context)).toBe(true);

        // Step 1: Zero handlers -> immediate unhandled response without waiting graceMs
        harness.emitRequest("req-unhandled", { graceMs: 5000 });
        expect(harness.shutdownResponses).toEqual([
          {
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: "req-unhandled",
            decision: "unhandled",
          },
        ]);

        // Step 2: Register deferred async handler and send req-inflight
        let releaseInflight!: (value: {
          readonly accepted: true;
          readonly code: string;
        }) => void;
        const inflightGate = new Promise<{
          readonly accepted: true;
          readonly code: string;
        }>((resolve) => {
          releaseInflight = resolve;
        });
        const handlerSpy = vi.fn(() => inflightGate);
        const unsubscribe =
          harness.client.context.onShutdownRequest(handlerSpy);

        harness.emitRequest("req-inflight");
        await Promise.resolve();
        expect(handlerSpy).toHaveBeenCalledTimes(1);

        // Step 3a: Duplicate requestId is silently ignored
        harness.emitRequest("req-inflight");
        await Promise.resolve();
        expect(handlerSpy).toHaveBeenCalledTimes(1);
        expect(harness.shutdownResponses).toHaveLength(1);

        // Step 3b: Concurrent different requestId immediately rejected with SHUTDOWN_IN_PROGRESS
        harness.emitRequest("req-concurrent");
        expect(harness.shutdownResponses).toHaveLength(2);
        expect(harness.shutdownResponses[1]).toEqual({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-concurrent",
          decision: "rejected",
          code: "SHUTDOWN_IN_PROGRESS",
          reason: "Another shutdown request is already in progress.",
        });

        // Step 4: Release req-inflight -> accepted cleanly
        releaseInflight({ accepted: true, code: "CLEAN_CLOSE" });
        await expect.poll(() => harness.shutdownResponses.length).toBe(3);
        expect(harness.shutdownResponses[2]).toEqual({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-inflight",
          decision: "accepted",
          code: "CLEAN_CLOSE",
        });

        // Unsubscribe is idempotent and restores fast unhandled behavior
        unsubscribe();
        unsubscribe();
        harness.emitRequest("req-after-unsub");
        expect(harness.shutdownResponses[3]).toEqual({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-after-unsub",
          decision: "unhandled",
        });
      } finally {
        harness.client.close();
      }
    });

    it("TC-04: enforces two-phase LIFO finalize() ordering, veto short-circuit, and error rollback", async () => {
      // Scenario 1: All accept in LIFO Phase A -> LIFO Phase B
      {
        const harness = createMockShutdownHarness();
        try {
          await harness.client.initialize();
          const trace: string[] = [];
          harness.client.context.onShutdownRequest(() => {
            trace.push("A1");
            return {
              accepted: true,
              code: "H1_OK",
              reason: "h1",
              finalize: () => {
                trace.push("F1");
              },
            };
          });
          harness.client.context.onShutdownRequest(() => {
            trace.push("A2");
          });
          harness.client.context.onShutdownRequest(() => {
            trace.push("A3");
            return {
              accepted: true,
              code: "H3_OK",
              reason: "h3",
              finalize: () => {
                trace.push("F3");
              },
            };
          });

          harness.emitRequest("req-s1");
          await expect.poll(() => harness.shutdownResponses.length).toBe(1);
          expect(trace).toEqual(["A3", "A2", "A1", "F3", "F1"]);
          expect(harness.shutdownResponses[0]).toEqual({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: "req-s1",
            decision: "accepted",
            code: "H1_OK",
            reason: "h1",
          });
        } finally {
          harness.client.close();
        }
      }

      // Scenario 2: Phase A rejection short-circuits and runs zero finalize() callbacks
      {
        const harness = createMockShutdownHarness();
        try {
          await harness.client.initialize();
          const trace: string[] = [];
          const f1 = vi.fn(() => {
            trace.push("F1");
          });
          const f3 = vi.fn(() => {
            trace.push("F3");
          });
          const h1 = vi.fn(() => {
            trace.push("A1");
            return { accepted: true as const, finalize: f1 };
          });
          harness.client.context.onShutdownRequest(h1);
          harness.client.context.onShutdownRequest(() => {
            trace.push("A2");
            return { accepted: false, code: "BUSY", reason: "exporting" };
          });
          harness.client.context.onShutdownRequest(() => {
            trace.push("A3");
            return { accepted: true, finalize: f3 };
          });

          harness.emitRequest("req-s2");
          await expect.poll(() => harness.shutdownResponses.length).toBe(1);
          expect(trace).toEqual(["A3", "A2"]);
          expect(h1).not.toHaveBeenCalled();
          expect(f3).not.toHaveBeenCalled();
          expect(f1).not.toHaveBeenCalled();
          expect(harness.shutdownResponses[0]).toEqual({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: "req-s2",
            decision: "rejected",
            code: "BUSY",
            reason: "exporting",
          });
        } finally {
          harness.client.close();
        }
      }

      // Scenario 3: Phase A throw short-circuits with HANDLER_ERROR and truncated reason
      {
        const harness = createMockShutdownHarness();
        try {
          await harness.client.initialize();
          const f1 = vi.fn();
          harness.client.context.onShutdownRequest(() => ({
            accepted: true,
            finalize: f1,
          }));
          harness.client.context.onShutdownRequest(() => {
            throw new Error(`boom-phase-a:${"x".repeat(2000)}`);
          });

          harness.emitRequest("req-s3");
          await expect.poll(() => harness.shutdownResponses.length).toBe(1);
          expect(f1).not.toHaveBeenCalled();
          const resp = harness.shutdownResponses[0]!;
          expect(resp.decision).toBe("rejected");
          expect(resp.code).toBe("HANDLER_ERROR");
          expect(resp.reason).toContain("boom-phase-a");
          expect(resp.reason!.length).toBeLessThanOrEqual(
            IPAB_SHUTDOWN_REASON_MAX_CHARS,
          );
        } finally {
          harness.client.close();
        }
      }

      // Scenario 4: Phase B finalize() throw stops remaining finalizers and reports FINALIZE_FAILED
      {
        const harness = createMockShutdownHarness();
        try {
          await harness.client.initialize();
          const f1 = vi.fn();
          harness.client.context.onShutdownRequest(() => ({
            accepted: true,
            finalize: f1,
          }));
          harness.client.context.onShutdownRequest(() => ({
            accepted: true,
            finalize: () => Promise.reject(new Error("disk full")),
          }));

          harness.emitRequest("req-s4");
          await expect.poll(() => harness.shutdownResponses.length).toBe(1);
          expect(f1).not.toHaveBeenCalled();
          expect(harness.shutdownResponses[0]).toEqual({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: "req-s4",
            decision: "rejected",
            code: "FINALIZE_FAILED",
            reason: "disk full",
          });
        } finally {
          harness.client.close();
        }
      }
    });

    it.each(["handler", "finalize"] as const)(
      "reports an empty non-Error %s rejection without accepting shutdown",
      async (stage) => {
        const harness = createMockShutdownHarness();
        try {
          await harness.client.initialize();
          const reject = vi.fn<() => Promise<never>>().mockRejectedValue("");
          harness.client.context.onShutdownRequest(
            stage === "handler"
              ? reject
              : () => ({ accepted: true, finalize: reject }),
          );
          harness.emitRequest(`empty-${stage}`);
          await expect.poll(() => harness.shutdownResponses.length).toBe(1);
          expect(harness.shutdownResponses[0]).toEqual({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: `empty-${stage}`,
            decision: "rejected",
            code: stage === "handler" ? "HANDLER_ERROR" : "FINALIZE_FAILED",
            reason:
              stage === "handler"
                ? "Shutdown handler threw an error."
                : "Shutdown finalize callback failed.",
          });
        } finally {
          harness.client.close();
        }
      },
    );

    it("sanitizes an empty veto and never invokes already-collected finalizers", async () => {
      const harness = createMockShutdownHarness();
      try {
        await harness.client.initialize();
        const finalize = vi.fn<() => void>();
        harness.client.context.onShutdownRequest(() => ({
          accepted: false,
          code: " ",
          reason: " ",
        }));
        harness.client.context.onShutdownRequest(() => ({
          accepted: true,
          finalize,
        }));
        harness.emitRequest("empty-veto");
        await expect.poll(() => harness.shutdownResponses.length).toBe(1);
        expect(harness.shutdownResponses[0]).toEqual({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "empty-veto",
          decision: "rejected",
          reason: "App declined shutdown request.",
        });
        expect(finalize).not.toHaveBeenCalled();
      } finally {
        harness.client.close();
      }
    });

    it.each([false, true])(
      "suppresses an accepted response after a finalizer cancels shutdown (remaining finalizer: %s)",
      async (hasRemainingFinalizer) => {
        const harness = createMockShutdownHarness();
        try {
          await harness.client.initialize();
          const skipped = vi.fn<() => void>();
          if (hasRemainingFinalizer) {
            harness.client.context.onShutdownRequest(() => ({
              accepted: true,
              finalize: skipped,
            }));
          }
          harness.client.context.onShutdownRequest(() => ({
            accepted: true,
            finalize: () => {
              harness.emitCancel("finalizer-cancel");
            },
          }));
          harness.unref.mockClear();
          harness.emitRequest("finalizer-cancel");
          await vi.waitFor(() => {
            expect(harness.unref).toHaveBeenCalled();
          });
          expect(skipped).not.toHaveBeenCalled();
          expect(harness.shutdownResponses).toEqual([]);
        } finally {
          harness.client.close();
        }
      },
    );

    it("TC-05: honors ShutdownCancelFrame abort fence and protects IPC ref until response flush callback completes", async () => {
      const harness = createMockShutdownHarness();
      try {
        await harness.client.initialize();

        // Step 1: Matching ShutdownCancelFrame aborts signal, skips finalize(), and suppresses late response
        let entered!: () => void;
        const handlerEntered = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let releaseHandler!: () => void;
        const handlerGate = new Promise<void>((resolve) => {
          releaseHandler = resolve;
        });
        let observedSignal: AbortSignal | undefined;
        const skippedFinalize = vi.fn();
        const unsubCancelTest = harness.client.context.onShutdownRequest(
          async (request) => {
            observedSignal = request.signal;
            entered();
            await handlerGate;
            return {
              accepted: true,
              code: "LATE_OK",
              finalize: skippedFinalize,
            };
          },
        );

        harness.emitRequest("req-cancel");
        await handlerEntered;
        expect(observedSignal?.aborted).toBe(false);

        harness.emitCancel("req-cancel");
        expect(observedSignal?.aborted).toBe(true);
        expect(observedSignal?.reason).toBeInstanceOf(IpabAbiError);
        expect((observedSignal?.reason as IpabAbiError).code).toBe(
          "OPERATION_ABORTED",
        );

        releaseHandler();
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(skippedFinalize).not.toHaveBeenCalled();
        expect(harness.shutdownResponses).toHaveLength(0);
        unsubCancelTest();

        // Subsequent new requestId works normally after cancellation
        const unsubAfter = harness.client.context.onShutdownRequest(() => ({
          accepted: true,
          code: "FRESH_OK",
        }));
        harness.emitRequest("req-after-cancel");
        await expect.poll(() => harness.shutdownResponses.length).toBe(1);
        expect(harness.shutdownResponses[0]).toEqual({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-after-cancel",
          decision: "accepted",
          code: "FRESH_OK",
        });
        unsubAfter();

        // Step 2: Non-matching cancel requestId is ignored
        let activeSignal: AbortSignal | undefined;
        let enteredActive!: () => void;
        const activeEntered = new Promise<void>((resolve) => {
          enteredActive = resolve;
        });
        let releaseActive!: () => void;
        const activeGate = new Promise<void>((resolve) => {
          releaseActive = resolve;
        });
        const unsubActive = harness.client.context.onShutdownRequest(
          async (request) => {
            activeSignal = request.signal;
            enteredActive();
            await activeGate;
            return { accepted: true };
          },
        );

        harness.emitRequest("req-active");
        await activeEntered;
        harness.emitCancel("req-other");
        expect(activeSignal?.aborted).toBe(false);
        releaseActive();
        await expect.poll(() => harness.shutdownResponses.length).toBe(2);
        expect(harness.shutdownResponses[1]?.requestId).toBe("req-active");
        expect(harness.shutdownResponses[1]?.decision).toBe("accepted");
        unsubActive();

        // Step 3: activeShutdownCount prevents port.unref() until port.send flush callback runs
        harness.setHoldCallbacks(true);
        const unsubFlush = harness.client.context.onShutdownRequest(() => ({
          accepted: true,
          code: "FLUSHED",
          finalize: () => {},
        }));
        harness.ref.mockClear();
        harness.unref.mockClear();

        harness.emitRequest("req-flush");
        expect(harness.ref).toHaveBeenCalledTimes(1);
        await expect.poll(() => harness.heldResponseCallbacks.length).toBe(1);
        expect(harness.shutdownResponses[2]).toEqual({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-flush",
          decision: "accepted",
          code: "FLUSHED",
        });
        // Flush callback not invoked yet -> activeShutdownCount > 0 -> unref MUST NOT have been called
        expect(harness.unref).not.toHaveBeenCalled();

        harness.flushResponseCallbacks();
        expect(harness.unref).toHaveBeenCalledTimes(1);
        unsubFlush();

        // Step 4: Disconnect/close during active shutdown aborts signal and suppresses response
        let disconnectSignal: AbortSignal | undefined;
        let enteredDisconnect!: () => void;
        const disconnectEntered = new Promise<void>((resolve) => {
          enteredDisconnect = resolve;
        });
        let releaseDisconnect!: () => void;
        const disconnectGate = new Promise<void>((resolve) => {
          releaseDisconnect = resolve;
        });
        const finalizeAfterDisconnect = vi.fn();
        harness.client.context.onShutdownRequest(async (request) => {
          disconnectSignal = request.signal;
          enteredDisconnect();
          await disconnectGate;
          return { accepted: true, finalize: finalizeAfterDisconnect };
        });
        harness.emitRequest("req-disconnect");
        await disconnectEntered;
        harness.inbound.emit("disconnect");
        expect(disconnectSignal?.aborted).toBe(true);
        releaseDisconnect();
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(finalizeAfterDisconnect).not.toHaveBeenCalled();
        expect(harness.shutdownResponses).toHaveLength(3);
      } finally {
        harness.client.close();
      }
    });

    it("suppresses HANDLER_ERROR and FINALIZE_FAILED responses when timeoutTimer aborts Phase A or Phase B", async () => {
      const harness = createMockShutdownHarness();
      try {
        await harness.client.initialize();
        // Phase A: handler throws when request.signal aborts on graceMs timeout
        const unsubA = harness.client.context.onShutdownRequest(
          (request) =>
            new Promise((_resolve, reject) => {
              request.signal.addEventListener(
                "abort",
                () => {
                  reject(
                    request.signal.reason instanceof Error
                      ? request.signal.reason
                      : new Error("aborted on timeout"),
                  );
                },
                { once: true },
              );
            }),
        );
        harness.emitRequest("req-timeout-phase-a", { graceMs: 25 });
        await new Promise((resolve) => setTimeout(resolve, 70));
        expect(harness.shutdownResponses).toEqual([]);
        unsubA();

        // Phase B: finalize throws when request.signal aborts on graceMs timeout
        const unsubB = harness.client.context.onShutdownRequest((request) => ({
          accepted: true,
          finalize: () =>
            new Promise<void>((_resolve, reject) => {
              request.signal.addEventListener(
                "abort",
                () => {
                  reject(new Error("finalize aborted on timeout"));
                },
                { once: true },
              );
            }),
        }));
        harness.emitRequest("req-timeout-phase-b", { graceMs: 25 });
        await new Promise((resolve) => setTimeout(resolve, 70));
        expect(harness.shutdownResponses).toEqual([]);
        unsubB();
      } finally {
        harness.client.close();
      }
    });
  },
);
