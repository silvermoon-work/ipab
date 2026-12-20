import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { CID } from "multiformats/cid";
import { hasShutdownNegotiation, readBoundedStream } from "@ipab/app-sdk";
import {
  IPAB_ABI_VERSION,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  type JsonRpcMessage,
  type OutputContent,
} from "@ipab/app-protocol";
import {
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  type ChannelCloseFrame,
  type ChannelMessageFrame,
  type KernelChannelHandler,
  type RetentionReleaseFrame,
  type RetentionResponseFrame,
  type RetentionSetFrame,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import {
  createContext,
  type Port,
  type Reply,
  type Request,
} from "../src/context.js";
import { ContextHandler, ContextServer } from "../src/ipc.js";
import { Ownership } from "../src/history.js";
import { appSchemaCid, CHUNK_BYTES, OutputSpace } from "../src/space.js";
import { State } from "../src/state.js";
import { fixture, importFiles } from "./helpers.js";

class MockIpcTransport extends EventEmitter {
  connected = true;
  readonly client = new EventEmitter();
  readonly ref = vi.fn();
  readonly unref = vi.fn();
  readonly sentToServer: Array<
    | Request
    | Reply
    | ChannelMessageFrame
    | ChannelCloseFrame
    | ShutdownResponseFrame
    | RetentionSetFrame
    | RetentionReleaseFrame
  > = [];
  readonly sentToClient: Array<
    | Reply
    | ChannelMessageFrame
    | ChannelCloseFrame
    | ShutdownRequestFrame
    | ShutdownCancelFrame
    | RetentionResponseFrame
  > = [];
  holdClientSends = false;
  private heldClientCallbacks: Array<() => void> = [];

  send(
    frame:
      | Reply
      | ChannelMessageFrame
      | ChannelCloseFrame
      | ShutdownRequestFrame
      | ShutdownCancelFrame
      | RetentionResponseFrame,
    callback?: (error: Error | null) => void,
  ): boolean {
    this.sentToClient.push(frame);
    queueMicrotask(() => {
      this.client.emit("message", frame);
      callback?.(null);
    });
    return true;
  }

  flushHeldClientSends(): void {
    this.holdClientSends = false;
    const pending = this.heldClientCallbacks.splice(
      0,
      this.heldClientCallbacks.length,
    );
    for (const fn of pending) fn();
  }

  disconnect(): void {
    this.connected = false;
    this.client.emit("disconnect");
    this.emit("disconnect");
  }

  port(): Port {
    return {
      send: (frame, callback) => {
        this.sentToServer.push(frame);
        const deliver = () => {
          this.emit("message", frame);
          callback(null);
        };
        if (this.holdClientSends && "kind" in frame) {
          this.heldClientCallbacks.push(deliver);
        } else {
          queueMicrotask(deliver);
        }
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

function bytesStream(chunks: readonly unknown[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++] as Uint8Array);
    },
  });
}

describe(
  "Phase 1 Layer 0 ABI, VFS get, Output put, and IPC Channels (TC-05..TC-16)",
  { tags: ["mock"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;
    let state: State;
    let owner: Ownership;
    let output: OutputSpace;
    let transport: MockIpcTransport;
    let server: ContextServer;
    let client: ReturnType<typeof createContext>;
    let fatal: ReturnType<typeof vi.fn<(error: Error) => void>>;
    const appCid = appSchemaCid.toString();

    async function setupServer(options?: {
      channels?: ReadonlyMap<string, KernelChannelHandler>;
      grantedCapabilities?: ReadonlySet<string>;
      resolveBundleReference?: (
        reference: string,
        signal: AbortSignal,
        swarm?: string,
      ) => Promise<{ cid: string; targetCid: string; swarm?: string }>;
      consoleHandlers?: {
        query: (req: unknown, signal: AbortSignal) => Promise<unknown>;
        refresh: (req: unknown, signal: AbortSignal) => Promise<unknown>;
        closePreview: (req: unknown, signal: AbortSignal) => Promise<unknown>;
        closeCommit: (req: unknown, signal: AbortSignal) => Promise<unknown>;
      };
      reportOpenSession?: (
        report: unknown,
        signal: AbortSignal,
      ) => Promise<void>;
    }): Promise<void> {
      client.close();
      await server.close();
      transport = new MockIpcTransport();
      fatal = vi.fn();
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid,
        ...options,
      });
      client = createContext(transport.port());
    }

    beforeEach(async () => {
      work = await fixture();
      state = new State(work.stateDir);
      owner = await Ownership.create(state, work.store, "abi-ipc", "abi-stage");
      output = new OutputSpace(work.store, owner, "abi-stage");
      transport = new MockIpcTransport();
      fatal = vi.fn();
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid,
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

    it.each([
      "read",
      "link",
      "beginOpenSession",
      "cancelOpenSession",
      "submitBundleResult",
    ])(
      "reclaims %s results when cancellation wins before the IPC reply",
      async (operation) => {
        let resolveOperation!: (value: unknown) => void;
        const pending = new Promise<unknown>((resolve) => {
          resolveOperation = resolve;
        });
        vi.spyOn(ContextHandler.prototype, "handle").mockReturnValueOnce(
          pending,
        );
        const cancelRead = vi
          .spyOn(ContextHandler.prototype, "cancelRead")
          .mockResolvedValue(undefined);
        const discarded = vi.spyOn(output, "discardBundleResult");
        const reply = new Promise<unknown>((accept) => {
          transport.client.once("message", accept);
        });
        transport.emit("message", {
          version: 1,
          kind: "rpc.request",
          id: 5001,
          operation,
          args: {},
        });
        transport.emit("message", {
          version: 1,
          kind: "rpc.request",
          id: 5002,
          operation: "cancel",
          args: 5001,
        });
        resolveOperation(7);
        expect(await reply).toMatchObject({
          id: 5001,
          error: "Context operation cancelled.",
          errorCode: "OPERATION_ABORTED",
        });
        if (operation === "read") {
          expect(cancelRead).toHaveBeenCalledWith(7, expect.any(Error));
        } else if (operation === "submitBundleResult") {
          expect(discarded).toHaveBeenCalledOnce();
        } else {
          await expect(output.finalize()).rejects.toThrow(
            "Context operation cancelled.",
          );
        }
        expect(fatal).not.toHaveBeenCalled();
      },
    );

    it("rejects queued Host sends when the channel closes before the open reply", async () => {
      let queued!: Promise<unknown>;
      await setupServer({
        grantedCapabilities: new Set(["channels"]),
        channels: new Map([
          [
            "ipab.early-close",
            {
              onOpen(endpoint) {
                queued = endpoint
                  .send({ jsonrpc: "2.0", method: "initialize" })
                  .then(
                    () => null,
                    (error: unknown) => error,
                  );
                return endpoint.close("Host cancelled startup");
              },
            },
          ],
        ]),
      });
      await client.initialize();
      const channel = await client.context.openChannel("ipab.early-close");
      await expect(queued).resolves.toMatchObject({ code: "CHANNEL_CLOSED" });
      await expect.poll(() => channel.closed).toBe(true);
      await expect(
        channel.send({ jsonrpc: "2.0", method: "after-close" }),
      ).rejects.toMatchObject({ code: "CHANNEL_CLOSED" });
      expect(fatal).not.toHaveBeenCalled();
    });

    it("stops buffered and live channel delivery immediately when a listener closes the endpoint", async () => {
      let endpoint!: Parameters<KernelChannelHandler["onOpen"]>[0];
      await setupServer({
        grantedCapabilities: new Set(["channels"]),
        channels: new Map([
          [
            "ipab.reentrant",
            {
              onOpen(opened) {
                endpoint = opened;
              },
            },
          ],
        ]),
      });
      await client.initialize();
      const channel = await client.context.openChannel("ipab.reentrant");
      const second = vi.fn();
      const unsubscribedClose = vi.fn();
      endpoint.onClose(unsubscribedClose)();
      for (const id of [1, 2, 3]) {
        transport.emit("message", {
          version: 1,
          kind: "channel.message",
          channelId: channel.channelId,
          payload: { jsonrpc: "2.0", method: "buffered", id },
        });
      }
      const first = vi.fn((message: JsonRpcMessage) => {
        if (message.id === 1) endpoint.onMessage(second);
        else void endpoint.close("Listener stopped delivery");
      });
      endpoint.onMessage(first);
      expect(first.mock.calls.map(([message]) => message.id)).toEqual([1, 2]);
      expect(second).not.toHaveBeenCalled();
      expect(unsubscribedClose).not.toHaveBeenCalled();
      await expect.poll(() => channel.closed).toBe(true);

      const live = await client.context.openChannel("ipab.reentrant");
      endpoint.onMessage(() => {
        void endpoint.close("Stopped live delivery");
      });
      endpoint.onMessage(second);
      transport.emit("message", {
        version: 1,
        kind: "channel.message",
        channelId: live.channelId,
        payload: { jsonrpc: "2.0", method: "live" },
      });
      expect(second).not.toHaveBeenCalled();
      await expect.poll(() => live.closed).toBe(true);
      expect(fatal).not.toHaveBeenCalled();
    });

    it("surfaces Host channel send callback failures without reporting success", async () => {
      let endpoint!: Parameters<KernelChannelHandler["onOpen"]>[0];
      await setupServer({
        grantedCapabilities: new Set(["channels"]),
        channels: new Map([
          [
            "ipab.failed-send",
            {
              onOpen(opened) {
                endpoint = opened;
              },
            },
          ],
        ]),
      });
      await client.initialize();
      await client.context.openChannel("ipab.failed-send");
      const failure = new Error("Owned IPC transport disconnected");
      vi.spyOn(transport, "send").mockImplementationOnce((_frame, callback) => {
        callback?.(failure);
        return false;
      });
      await expect(
        endpoint.send({ jsonrpc: "2.0", method: "ping" }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED", cause: failure });
    });

    it("rejects malformed legacy reads and inspections without allocating streams and refuses RPC after close", async () => {
      const handler = new ContextHandler({
        store: work.store,
        owner,
        output,
        appCid,
        enableChannels: true,
      });
      const signal = new AbortController().signal;
      expect(
        await handler.handle(
          "handshake",
          { clientAbiVersion: IPAB_ABI_VERSION },
          signal,
        ),
      ).toHaveProperty("capabilities", expect.arrayContaining(["channels"]));
      for (const badArgs of [
        null,
        {},
        { clientAbiVersion: 0 },
        { clientAbiVersion: 2 },
        { clientAbiVersion: "1" },
      ]) {
        await expect(
          handler.handle("handshake", badArgs, signal),
        ).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "ABI_UNSUPPORTED",
        });
      }
      for (const [operation, args, message] of [
        ["inspectBundle", { reference: "" }, "1..2048"],
        ["inspectBundle", { reference: "x".repeat(2049) }, "1..2048"],
        ["read", { rootCid: 123 }, "Invalid read request"],
        ["read", { rootCid: appCid, path: 123 }, "Invalid read request"],
      ] as const) {
        await expect(handler.handle(operation, args, signal)).rejects.toThrow(
          message,
        );
      }
      expect(handler.activeStreamCount).toBe(0);
      await handler.close();
      await expect(handler.handle("handshake", {}, signal)).rejects.toThrow(
        "Context handler is closed.",
      );
      expect(handler.activeStreamCount).toBe(0);
    });

    it("TC-05: performs v1 handshake without legacy fallback and exposes immutable 6 primitives", async () => {
      // Uninitialized appCid throws IpabAbiError("OPERATION_FAILED")
      expect(() => client.context.appCid).toThrow(IpabAbiError);
      try {
        void client.context.appCid;
      } catch (error) {
        expect(error).toBeInstanceOf(IpabAbiError);
        expect((error as IpabAbiError).code).toBe("OPERATION_FAILED");
      }

      await client.initialize();
      expect(client.context.abiVersion).toBe(IPAB_ABI_VERSION);
      expect(client.context.appCid).toBe(appCid);
      expect(client.context.capabilities.has("vfs")).toBe(true);
      expect(client.context.capabilities.has("output")).toBe(true);
      expect(client.context.capabilities.has("channels")).toBe(false);
      expect(client.context.capabilities.has("open-session")).toBe(true);
      expect(client.context.capabilities.has("raw-block")).toBe(true);
      expect(typeof client.context.get).toBe("function");
      expect(typeof client.context.put).toBe("function");
      expect(typeof client.context.openChannel).toBe("function");

      // Read-only properties cannot be reassigned in strict mode
      expect(() => {
        (client.context as { abiVersion: number }).abiVersion = 99;
      }).toThrow(TypeError);
      expect(() => {
        (client.context as { appCid: string }).appCid = "spoofed";
      }).toThrow(TypeError);
      expect(() => {
        (client.context as { capabilities: ReadonlySet<string> }).capabilities =
          new Set();
      }).toThrow(TypeError);

      // Legacy identity RPC still works on ContextHandler
      const legacyId = await server.handler.handle(
        "identity",
        null,
        new AbortController().signal,
      );
      expect(legacyId).toBe(appCid);

      // Clean new runtime does NOT fall back to identity when kernel rejects handshake
      const legacyOperations: string[] = [];
      const legacyEmitter = new EventEmitter();
      const legacyPort: Port = {
        send(frame, cb) {
          if ("operation" in frame) {
            legacyOperations.push(frame.operation);
            queueMicrotask(() => {
              legacyEmitter.emit("message", {
                version: 1,
                kind: "rpc.reply",
                id: frame.id,
                error: "Unknown context operation.",
              } satisfies Reply);
              cb(null);
            });
          } else {
            cb(null);
          }
        },
        on: (ev, fn) => legacyEmitter.on(ev, fn),
        off: (ev, fn) => legacyEmitter.off(ev, fn),
      };
      const legacyClient = createContext(legacyPort);
      await expect(legacyClient.initialize()).rejects.toThrow(
        "Unknown context operation.",
      );
      expect(legacyOperations).toEqual(["handshake"]);
      legacyClient.close();

      // Non-v1 abiVersion rejected with ABI_UNSUPPORTED
      const futureEmitter = new EventEmitter();
      const futurePort: Port = {
        send(frame, cb) {
          if ("operation" in frame) {
            queueMicrotask(() => {
              futureEmitter.emit("message", {
                version: 1,
                kind: "rpc.reply",
                id: frame.id,
                result: { abiVersion: 2, appCid, capabilities: [] },
              } satisfies Reply);
              cb(null);
            });
          } else {
            cb(null);
          }
        },
        on: (ev, fn) => futureEmitter.on(ev, fn),
        off: (ev, fn) => futureEmitter.off(ev, fn),
      };
      const futureClient = createContext(futurePort);
      await expect(futureClient.initialize()).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "ABI_UNSUPPORTED",
      });
      futureClient.close();
    });

    it("TC-06: multi-host IPC boundary forbids channels in HTTP proxy ContextHandler and advertises channels only when registered", async () => {
      // ContextServer without registered channels MUST NOT advertise "channels"
      await client.initialize();
      expect(client.context.capabilities.has("channels")).toBe(false);

      // ContextServer WITH a registered channel advertises "channels"
      await setupServer({
        channels: new Map([["ipab.test.echo", { onOpen() {} }]]),
      });
      await client.initialize();
      expect(client.context.capabilities.has("channels")).toBe(true);

      // ContextHandler with enableChannels: false (daemon-api.ts / cli-daemon.ts proxy mode)
      const proxyHandler = new ContextHandler({
        store: work.store,
        owner,
        output,
        appCid,
        enableChannels: false,
      });
      const proxyEmitter = new EventEmitter();
      const sentFrames: unknown[] = [];
      const proxyPort: Port = {
        send(frame, cb) {
          sentFrames.push(frame);
          cb(null);
          if ("operation" in frame) {
            void proxyHandler
              .handle(frame.operation, frame.args, new AbortController().signal)
              .then(
                (result) => {
                  proxyEmitter.emit("message", {
                    version: 1,
                    kind: "rpc.reply",
                    id: frame.id,
                    result,
                  } satisfies Reply);
                },
                (err: unknown) => {
                  const code =
                    err instanceof Error && "code" in err
                      ? String((err as { code: unknown }).code)
                      : undefined;
                  proxyEmitter.emit("message", {
                    version: 1,
                    kind: "rpc.reply",
                    id: frame.id,
                    error: err instanceof Error ? err.message : String(err),
                    ...(code ? { errorCode: code } : {}),
                  } satisfies Reply);
                },
              );
          }
        },
        on: (ev, fn) => proxyEmitter.on(ev, fn),
        off: (ev, fn) => proxyEmitter.off(ev, fn),
      };
      const proxyClient = createContext(proxyPort);
      try {
        await proxyClient.initialize();
        expect(proxyClient.context.capabilities.has("channels")).toBe(false);
        await expect(
          proxyClient.context.openChannel("ipab.test.echo"),
        ).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "CHANNEL_UNSUPPORTED",
        });
        await expect(
          proxyClient.context.openChannel("acme.demo"),
        ).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "CHANNEL_UNSUPPORTED",
        });
        // No channel event frames sent over proxy
        expect(
          sentFrames.some(
            (f) =>
              typeof f === "object" &&
              f !== null &&
              "kind" in f &&
              ((f as { kind?: unknown }).kind === "channel.message" ||
                (f as { kind?: unknown }).kind === "channel.close"),
          ),
        ).toBe(false);
        // Direct channelOpen RPC to proxyHandler also rejects with CHANNEL_UNSUPPORTED
        await expect(
          proxyHandler.handle(
            "channelOpen",
            { name: "ipab.test.echo" },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });
      } finally {
        proxyClient.close();
        await proxyHandler.close();
      }
    });

    it("TC-07: get reads directories by CID and ipab:// URI, retains non-v7 roots, and enforces 1 MiB limit", async () => {
      const dirCid = await importFiles(work.store, {
        "readme.txt": "hello",
        "sub/nested.txt": "world",
        "sub/deep/leaf.txt": "leaf",
      });
      const v7RootCid = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Swarm Root",
          entry: "index.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({
          contentType: "application/json",
        }),
        "index.json": "{}",
      });
      // Resolve mock for ipab:// URIs
      const resolveRef = vi.fn((reference: string, signal: AbortSignal) => {
        signal.throwIfAborted();
        if (reference === "ipab://local/docs") {
          return Promise.resolve({ cid: dirCid, targetCid: dirCid });
        }
        if (reference === "ipab://local/v7root") {
          return Promise.resolve({ cid: v7RootCid, targetCid: v7RootCid });
        }
        return Promise.reject(new Error("Unknown URI"));
      });
      await setupServer({ resolveBundleReference: resolveRef });
      await client.initialize();

      const retainSpy = vi.spyOn(owner, "retain");

      // Directory lookup by CID
      const rootNode = await client.context.get(dirCid);
      expect(rootNode.type).toBe("directory");
      if (rootNode.type === "directory") {
        expect(rootNode.cid).toBe(CID.parse(dirCid).toV1().toString());
        expect(
          rootNode.entries.map((e) => `${e.name}:${e.type}`).sort(),
        ).toEqual(["readme.txt:file", "sub:directory"]);
        const readmeEntry = rootNode.entries.find(
          (e) => e.name === "readme.txt",
        );
        expect(readmeEntry?.size).toBe(5);
      }
      expect(retainSpy).toHaveBeenCalled();

      // Subdirectory lookup
      const subNode = await client.context.get(dirCid, "sub");
      expect(subNode.type).toBe("directory");
      if (subNode.type === "directory") {
        expect(
          subNode.entries.map((e) => `${e.name}:${e.type}`).sort(),
        ).toEqual(["deep:directory", "nested.txt:file"]);
      }

      // ipab:// URI lookup
      const uriDir = await client.context.get("ipab://local/docs");
      expect(uriDir.type).toBe("directory");
      const uriNested = await client.context.get("ipab://local/docs", "sub");
      expect(uriNested.type).toBe("directory");
      expect(resolveRef).toHaveBeenCalledTimes(2);

      // v7 Swarm Root directory browse works cleanly
      const v7Dir = await client.context.get("ipab://local/v7root");
      expect(v7Dir.type).toBe("directory");

      // Invalid target & unsafe paths reject with IpabAbiError("OPERATION_FAILED")
      await expect(client.context.get("")).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      await expect(client.context.get("a".repeat(2049))).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      for (const badPath of [
        "/leading",
        "trailing/",
        "a//b",
        ".",
        "..",
        "a\\b",
        "a%20b",
        "a\u0001b",
        "a:b",
        "a.",
        "a ",
      ]) {
        await expect(client.context.get(dirCid, badPath)).rejects.toMatchObject(
          {
            name: "IpabAbiError",
            code: "OPERATION_FAILED",
          },
        );
      }

      // Non-existent CID / subpath
      await expect(client.context.get("not-a-valid-cid")).rejects.toMatchObject(
        {
          name: "IpabAbiError",
          code: "OPERATION_FAILED",
        },
      );
      await expect(
        client.context.get(dirCid, "does-not-exist"),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });

      // Oversized directory (> 1 MiB JSON response)
      const originalRead = work.store.read.bind(work.store);
      vi.spyOn(work.store, "read").mockImplementation(async (target, opts) => {
        const node = await originalRead(target, opts);
        if (target.toString() === dirCid && node.type === "directory") {
          const fakeFileCid = CID.parse(dirCid);
          return {
            ...node,
            entries: async function* () {
              await Promise.resolve();
              // 12,000 entries × ~120 bytes JSON each > 1 MiB
              for (let i = 0; i < 12000; i += 1) {
                yield {
                  name: `entry-${String(i).padStart(5, "0")}-${"x".repeat(40)}.txt`,
                  cid: fakeFileCid,
                  size: 1n,
                  path: "",
                  depth: 1,
                } as never;
              }
            },
          };
        }
        return node;
      });
      await expect(client.context.get(dirCid)).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
    }, 20000);

    it("TC-08: get opens file streams lazily, supports single-file CID direct read, and leaks zero handles", async () => {
      await client.initialize();
      const payload = new Uint8Array(CHUNK_BYTES * 2 + 1234);
      for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
      const dirCid = await importFiles(work.store, { "large.bin": payload });
      const fileCid = (await work.store.read(`${dirCid}/large.bin`)).cid
        .toV1()
        .toString();

      const handleSpy = vi.spyOn(server.handler, "handle");

      // 40 metadata-only get() calls without reading content
      for (let i = 0; i < 40; i += 1) {
        const node =
          i % 2 === 0
            ? await client.context.get(fileCid)
            : await client.context.get(dirCid, "large.bin");
        expect(node.type).toBe("file");
        if (node.type === "file") {
          expect(node.cid).toBe(fileCid);
          expect(node.size).toBe(payload.byteLength);
        }
      }
      const readCallsBefore = handleSpy.mock.calls.filter(
        ([op]) => op === "read",
      );
      expect(readCallsBefore).toHaveLength(0);
      expect(server.handler.activeStreamCount).toBe(0);

      // Consume file stream from single-file CID get()
      const fileNode = await client.context.get(fileCid);
      expect(fileNode.type).toBe("file");
      if (fileNode.type === "file") {
        const chunks: Uint8Array[] = [];
        const reader = fileNode.content.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          expect(next.value.byteLength).toBeLessThanOrEqual(CHUNK_BYTES);
          chunks.push(next.value);
        }
        const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
        const reassembled = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          reassembled.set(c, offset);
          offset += c.byteLength;
        }
        expect(reassembled).toEqual(payload);
      }

      const readCallsAfter = handleSpy.mock.calls.filter(
        ([op]) => op === "read",
      );
      expect(readCallsAfter).toHaveLength(1);
      expect(readCallsAfter[0]?.[1]).toEqual({ rootCid: fileCid });
      expect(server.handler.activeStreamCount).toBe(0);
    }, 20000);

    it("TC-09: get aborts cleanly during lookup, before first pull (0 RPCs), and mid-stream", async () => {
      await client.initialize();
      const payload = new Uint8Array(CHUNK_BYTES * 3).fill(7);
      const dirCid = await importFiles(work.store, { "big.bin": payload });
      const fileCid = (await work.store.read(`${dirCid}/big.bin`)).cid
        .toV1()
        .toString();

      // 1. Pre-aborted lookup
      const preAborted = new AbortController();
      preAborted.abort(new Error("stop-lookup"));
      await expect(
        client.context.get(fileCid, undefined, { signal: preAborted.signal }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_ABORTED",
      });

      // 2. Abort after get() returns file node, BEFORE first pull() -> 0 kernel read RPCs
      const handleSpy = vi.spyOn(server.handler, "handle");
      const ac2 = new AbortController();
      const node2 = await client.context.get(fileCid, undefined, {
        signal: ac2.signal,
      });
      expect(node2.type).toBe("file");
      handleSpy.mockClear();
      ac2.abort(new Error("pre-pull-abort"));
      if (node2.type === "file") {
        await expect(node2.content.getReader().read()).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "OPERATION_ABORTED",
        });
      }
      expect(handleSpy).not.toHaveBeenCalled();
      expect(server.handler.activeStreamCount).toBe(0);

      // 3. Abort mid-stream via signal after first chunk
      const ac3 = new AbortController();
      const node3 = await client.context.get(fileCid, undefined, {
        signal: ac3.signal,
      });
      if (node3.type === "file") {
        const reader = node3.content.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        expect(server.handler.activeStreamCount).toBe(1);
        ac3.abort(new Error("mid-stream-abort"));
        await expect(reader.read()).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "OPERATION_ABORTED",
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(server.handler.activeStreamCount).toBe(0);

      // 4. Cancel mid-stream via reader.cancel("done")
      const node4 = await client.context.get(fileCid);
      if (node4.type === "file") {
        const reader = node4.content.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        expect(server.handler.activeStreamCount).toBe(1);
        await reader.cancel("done");
      }
      expect(server.handler.activeStreamCount).toBe(0);
    }, 20000);

    it("TC-10: put streams with 64 KiB chunking, 1-in-flight backpressure, and shared 32-stream cap", async () => {
      await client.initialize();
      const big = new Uint8Array(CHUNK_BYTES * 2 + 500);
      for (let i = 0; i < big.length; i += 1) big[i] = (i * 7) & 0xff;

      let activeChunks = 0;
      let maxConcurrentChunks = 0;
      const chunkSizes: number[] = [];
      const origHandle = server.handler.handle.bind(server.handler);
      vi.spyOn(server.handler, "handle").mockImplementation(
        async (op, args, sig) => {
          if (op === "chunk") {
            activeChunks += 1;
            maxConcurrentChunks = Math.max(maxConcurrentChunks, activeChunks);
            const bytes = (args as { bytes: Uint8Array }).bytes;
            chunkSizes.push(bytes.byteLength);
            await new Promise((r) => setTimeout(r, 5));
            try {
              return await origHandle(op, args, sig);
            } finally {
              activeChunks -= 1;
            }
          }
          return origHandle(op, args, sig);
        },
      );

      const writtenCid = await client.context.put(
        "reports/out.bin",
        bytesStream([big]),
      );
      expect(CID.parse(writtenCid).toV1().toString()).toBe(writtenCid);
      expect(maxConcurrentChunks).toBe(1);
      expect(chunkSizes).toEqual([CHUNK_BYTES, CHUNK_BYTES, 500]);

      const readBack = await client.context.get(writtenCid);
      expect(readBack.type).toBe("file");
      if (readBack.type === "file") {
        const bytes = await readBoundedStream(readBack.content, big.byteLength);
        expect(bytes).toEqual(big);
      }

      // Shared 32-stream cap across get read streams
      const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
      for (let i = 0; i < 32; i += 1) {
        const node = await client.context.get(writtenCid);
        if (node.type === "file") {
          const reader = node.content.getReader();
          await reader.read(); // opens stream
          readers.push(reader);
        }
      }
      expect(server.handler.activeStreamCount).toBe(32);
      // 33rd stream (put) rejected with OPERATION_FAILED
      await expect(
        client.context.put(
          "overflow.bin",
          bytesStream([new Uint8Array([1, 2, 3])]),
        ),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      for (const r of readers) await r.cancel();
      expect(server.handler.activeStreamCount).toBe(0);

      // Invalid path and non-Uint8Array chunk
      await expect(
        client.context.put("../escape", bytesStream([new Uint8Array([1])])),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      await expect(
        client.context.put("bad-chunk.bin", bytesStream(["not-bytes"])),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
    }, 20000);

    it("TC-10b: unfinished write stream at server close fails output with OUTPUT_PENDING", async () => {
      await client.initialize();
      const stalledStream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise(() => {});
        },
      });
      void client.context.put("unfinished.bin", stalledStream).catch(() => {});
      await new Promise((r) => setTimeout(r, 30));
      expect(server.handler.activeStreamCount).toBe(1);
      await server.close();
      client.close();
      await expect(output.finalize()).rejects.toMatchObject({
        code: "OUTPUT_PENDING",
      });
    });

    it("TC-11: put zero-copy { cid } returns canonical CIDv1, rejects bare strings, and abort prevents ghost commit", async () => {
      await client.initialize();
      const dirCid = await importFiles(work.store, {
        "hello.txt": "hello zero-copy",
      });
      const fileCid = (await work.store.read(`${dirCid}/hello.txt`)).cid
        .toV1()
        .toString();

      const handleSpy = vi.spyOn(server.handler, "handle");
      const linkedFileCid = await client.context.put("linked/file.txt", {
        cid: fileCid,
      });
      const linkedDirCid = await client.context.put("linked/dir", {
        cid: dirCid,
      });
      expect(linkedFileCid).toBe(fileCid);
      expect(linkedDirCid).toBe(CID.parse(dirCid).toV1().toString());
      expect(
        handleSpy.mock.calls.filter(([op]) => op === "write"),
      ).toHaveLength(0);
      expect(handleSpy.mock.calls.filter(([op]) => op === "link")).toHaveLength(
        2,
      );

      // Bare string and invalid { cid } rejected
      await expect(
        client.context.put("bad.txt", fileCid as unknown as OutputContent),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      await expect(
        client.context.put("bad-cid.txt", { cid: "not-a-cid" }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });

      const finalized = await output.finalize();
      expect(
        (await work.store.read(`${finalized}/linked/file.txt`)).cid
          .toV1()
          .toString(),
      ).toBe(fileCid);

      // Abort during link completion race prevents ghost commit
      const output2 = new OutputSpace(work.store, owner, "abi-stage-2");
      output = output2;
      await setupServer();
      await client.initialize();
      let releaseLink!: () => void;
      const linkGate = new Promise<void>((resolve) => {
        releaseLink = resolve;
      });
      let enteredLink!: () => void;
      const linkEntered = new Promise<void>((resolve) => {
        enteredLink = resolve;
      });
      const origLink = output2.link.bind(output2);
      vi.spyOn(output2, "link").mockImplementation(async (...args) => {
        await origLink(...args);
        enteredLink();
        await linkGate;
      });
      const ac = new AbortController();
      const racePromise = client.context.put(
        "ghost.txt",
        { cid: fileCid },
        { signal: ac.signal },
      );
      await linkEntered;
      ac.abort(new Error("abort-link-race"));
      await new Promise((r) => setTimeout(r, 10));
      releaseLink();
      await expect(racePromise).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_ABORTED",
      });
      await expect(output2.finalize()).rejects.toThrow();
    }, 20000);

    it("TC-12: openChannel enforces naming whitelist, capability authorization, authoritative appCid, and single-active conflict", async () => {
      const openedContexts: Array<{
        name: string;
        appCid: string;
        metadata?: Readonly<Record<string, unknown>>;
      }> = [];
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.test.echo",
          {
            onOpen(endpoint, ctx) {
              openedContexts.push({
                name: endpoint.name,
                appCid: ctx.appCid,
                ...(ctx.metadata !== undefined
                  ? { metadata: ctx.metadata }
                  : {}),
              });
            },
          },
        ],
        [
          "ipab.sys.sessions",
          {
            requiredCapability: "ipab.sys.sessions",
            onOpen(endpoint, ctx) {
              openedContexts.push({ name: endpoint.name, appCid: ctx.appCid });
            },
          },
        ],
        [
          "acme.custom-v1",
          {
            onOpen(endpoint, ctx) {
              openedContexts.push({ name: endpoint.name, appCid: ctx.appCid });
            },
          },
        ],
      ]);

      // Unprivileged process
      await setupServer({ channels });
      await client.initialize();

      // Invalid names
      for (const bad of ["", "Ipab.Test", "bad/name", "a".repeat(65)]) {
        await expect(client.context.openChannel(bad)).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "OPERATION_FAILED",
        });
      }

      // Unregistered channels -> CHANNEL_UNSUPPORTED
      for (const unreg of [
        "ipab.mcp",
        "ipab.ext.unknown",
        "vendor.unregistered",
      ]) {
        await expect(client.context.openChannel(unreg)).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "CHANNEL_UNSUPPORTED",
        });
      }

      // Missing capability -> CHANNEL_FORBIDDEN
      await expect(
        client.context.openChannel("ipab.sys.sessions"),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_FORBIDDEN",
      });

      // Authoritative appCid ignores spoofed metadata
      const echoCh = await client.context.openChannel("ipab.test.echo", {
        metadata: { appCid: "bafy-spoofed", sessionId: "fake" },
      });
      expect(openedContexts.at(-1)?.appCid).toBe(appCid);
      expect(openedContexts.at(-1)?.metadata).toEqual({
        appCid: "bafy-spoofed",
        sessionId: "fake",
      });

      // Custom non-ipab.* channel
      const customCh = await client.context.openChannel("acme.custom-v1");
      expect(customCh.name).toBe("acme.custom-v1");
      await customCh.close();

      // Duplicate open -> CHANNEL_ALREADY_OPEN; reopen succeeds after close
      await expect(
        client.context.openChannel("ipab.test.echo"),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_ALREADY_OPEN",
      });
      await echoCh.close();
      await new Promise((r) => setTimeout(r, 10));
      const reopened = await client.context.openChannel("ipab.test.echo");
      expect(reopened.closed).toBe(false);
      await reopened.close();

      // Privileged process with granted capability
      await setupServer({
        channels,
        grantedCapabilities: new Set(["ipab.sys.sessions"]),
      });
      await client.initialize();
      expect(client.context.capabilities.has("ipab.sys.sessions")).toBe(true);
      const sysCh = await client.context.openChannel("ipab.sys.sessions");
      expect(sysCh.name).toBe("ipab.sys.sessions");
      await sysCh.close();
    });

    it("TC-13: bidirectional JSON-RPC 2.0 frames coexist with v1 RPCs, enforce payload limit and 64 in-flight backpressure", async () => {
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.test.echo",
          {
            onOpen(endpoint) {
              endpoint.onMessage((msg) => {
                void endpoint.send({
                  jsonrpc: "2.0",
                  id: msg.id ?? null,
                  result: { echo: msg },
                });
              });
            },
          },
        ],
        [
          "ipab.test.small",
          {
            maxFrameBytes: 4096,
            onOpen(endpoint) {
              endpoint.onMessage((msg) => {
                void endpoint.send({
                  jsonrpc: "2.0",
                  result: { ok: true, id: msg.id ?? null },
                });
              });
            },
          },
        ],
      ]);
      await setupServer({ channels });
      await client.initialize();

      const fileCid = await importFiles(work.store, { "a.txt": "ok" });
      const ch = await client.context.openChannel("ipab.test.echo");
      const received: JsonRpcMessage[] = [];
      ch.onMessage((msg) => received.push(msg));

      // Concurrent JSON-RPC 2.0 + v1 get RPC
      await Promise.all([
        ch.send({ jsonrpc: "2.0", id: 1, method: "ping", params: { n: 1 } }),
        client.context.get(fileCid),
      ]);
      await new Promise((r) => setTimeout(r, 20));
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: { echo: { method: "ping" } },
      });

      // Exact maxFrameBytes vs +1 byte on ipab.test.small (4096)
      const small = await client.context.openChannel("ipab.test.small");
      const prefix = '{"jsonrpc":"2.0","data":"';
      const suffix = '"}';
      const exactPad = 4096 - prefix.length - suffix.length;
      await expect(
        small.send({ jsonrpc: "2.0", data: "x".repeat(exactPad) }),
      ).resolves.toBeUndefined();
      await expect(
        small.send({ jsonrpc: "2.0", data: "x".repeat(exactPad + 1) }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_PAYLOAD_INVALID",
      });

      // Exact 1 MiB + 1 byte on ipab.test.echo
      const over1MiB = IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES;
      await expect(
        ch.send({ jsonrpc: "2.0", data: "a".repeat(over1MiB) }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_PAYLOAD_INVALID",
      });

      // Non-JSON payloads (function, Symbol, BigInt, circular)
      const circular: Record<string, unknown> = { jsonrpc: "2.0" };
      circular.self = circular;
      for (const bad of [
        { jsonrpc: "2.0", fn: () => {} },
        { jsonrpc: "2.0", sym: Symbol("s") },
        { jsonrpc: "2.0", big: 1n },
        circular,
      ]) {
        await expect(ch.send(bad)).rejects.toMatchObject({
          name: "IpabAbiError",
          code: "CHANNEL_PAYLOAD_INVALID",
        });
      }

      // 64 in-flight backpressure
      transport.holdClientSends = true;
      const inflightPromises: Array<Promise<void>> = [];
      for (let i = 0; i < IPAB_CHANNEL_MAX_IN_FLIGHT; i += 1) {
        inflightPromises.push(
          ch.send({ jsonrpc: "2.0", method: "notify", params: { i } }),
        );
      }
      await expect(
        ch.send({ jsonrpc: "2.0", method: "notify", params: { i: 65 } }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_BACKPRESSURE",
      });
      transport.flushHeldClientSends();
      await Promise.all(inflightPromises);
      await expect(
        ch.send({ jsonrpc: "2.0", method: "after-flush" }),
      ).resolves.toBeUndefined();

      await small.close();
      await ch.close();

      // Malformed frame triggers fatal fast-fail
      transport.emit("message", { version: 1, bogus: "malformed" });
      expect(fatal).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Invalid IPAB context frame." }),
      );
    });

    it("TC-14: pre-listener 64-frame micro-buffer, ref/unref keepalive, and idempotent close", async () => {
      let pushCount = 5;
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.test.burst",
          {
            onOpen(endpoint) {
              const targetCount = pushCount;
              const pushSequential = async () => {
                for (let i = 0; i < targetCount; i += 1) {
                  if (endpoint.closed) break;
                  await endpoint.send({
                    jsonrpc: "2.0",
                    method: "tick",
                    params: { seq: i },
                  });
                }
              };
              void pushSequential().catch(() => {});
            },
          },
        ],
      ]);
      await setupServer({ channels });
      await client.initialize();

      // 5 frames buffered FIFO
      pushCount = 5;
      const ch5 = await client.context.openChannel("ipab.test.burst");
      await new Promise((r) => setTimeout(r, 20));
      const got5: number[] = [];
      ch5.onMessage((msg) => got5.push((msg.params as { seq: number }).seq));
      expect(got5).toEqual([0, 1, 2, 3, 4]);
      await ch5.close();
      await new Promise((r) => setTimeout(r, 10));

      // 64 frames buffered FIFO (exact boundary)
      pushCount = IPAB_CHANNEL_PRE_LISTENER_BUFFER;
      const ch64 = await client.context.openChannel("ipab.test.burst");
      await new Promise((r) => setTimeout(r, 30));
      const got64: number[] = [];
      ch64.onMessage((msg) => got64.push((msg.params as { seq: number }).seq));
      expect(got64).toHaveLength(64);
      expect(got64[0]).toBe(0);
      expect(got64[63]).toBe(63);
      await ch64.close();
      await new Promise((r) => setTimeout(r, 10));

      // 65 frames overflows micro-buffer and closes channel
      pushCount = IPAB_CHANNEL_PRE_LISTENER_BUFFER + 1;
      const ch65 = await client.context.openChannel("ipab.test.burst");
      const closeReasons: Array<string | undefined> = [];
      ch65.onClose((reason) => closeReasons.push(reason));
      await new Promise((r) => setTimeout(r, 30));
      expect(ch65.closed).toBe(true);
      expect(closeReasons).toHaveLength(1);

      // Keepalive ref/unref + idempotent close("bye")
      pushCount = 0;
      const fileCid = await importFiles(work.store, { "k.txt": "ok" });
      transport.ref.mockClear();
      transport.unref.mockClear();
      const chKeep = await client.context.openChannel("ipab.test.burst");
      expect(transport.ref).toHaveBeenCalled();
      expect(transport.unref).not.toHaveBeenCalled();
      // Completing a get RPC while channel is open must NOT unref
      await client.context.get(fileCid);
      expect(transport.unref).not.toHaveBeenCalled();

      const onCloseSpy = vi.fn();
      chKeep.onClose(onCloseSpy);
      await chKeep.close("bye");
      expect(chKeep.closed).toBe(true);
      expect(transport.unref).toHaveBeenCalledTimes(1);
      await chKeep.close("bye");
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(onCloseSpy).toHaveBeenCalledWith("bye");
      expect(
        transport.sentToServer.some(
          (f) =>
            "kind" in f &&
            f.kind === "channel.close" &&
            f.channelId === chKeep.channelId &&
            f.reason === "bye",
        ),
      ).toBe(true);
      await expect(
        chKeep.send({ jsonrpc: "2.0", method: "ping" }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_CLOSED",
      });
    });

    it("TC-15: openChannel handshake abort cleanup and disconnect/close atomic cleanup", async () => {
      let releaseOpen!: () => void;
      let openSignal: AbortSignal | undefined;
      let closeHookCount = 0;
      let shouldWaitForGate = true;
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.test.slow",
          {
            async onOpen(endpoint, ctx) {
              openSignal = ctx.signal;
              endpoint.onClose(() => {
                closeHookCount += 1;
              });
              if (shouldWaitForGate) {
                await new Promise<void>((resolve) => {
                  releaseOpen = resolve;
                });
              }
            },
          },
        ],
        [
          "ipab.test.two",
          {
            onOpen(endpoint) {
              endpoint.onClose(() => {
                closeHookCount += 1;
              });
            },
          },
        ],
      ]);
      await setupServer({ channels });
      await client.initialize();

      // 1. Abort while onOpen is pending
      const ac = new AbortController();
      const openPromise = client.context.openChannel("ipab.test.slow", {
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 15));
      ac.abort(new Error("abort-open"));
      await new Promise((r) => setTimeout(r, 15));
      expect(openSignal?.aborted).toBe(true);
      releaseOpen();
      await expect(openPromise).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_ABORTED",
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(server.activeChannelCount).toBe(0);
      expect(closeHookCount).toBe(1);

      // 2. Open 2 channels then disconnect -> atomic cleanup on both sides
      shouldWaitForGate = false;
      closeHookCount = 0;
      const c1 = await client.context.openChannel("ipab.test.slow");
      const c2 = await client.context.openChannel("ipab.test.two");
      const clientCloses = [vi.fn(), vi.fn()];
      c1.onClose(clientCloses[0]!);
      c2.onClose(clientCloses[1]!);
      expect(server.activeChannelCount).toBe(2);

      transport.disconnect();
      expect(c1.closed).toBe(true);
      expect(c2.closed).toBe(true);
      expect(clientCloses[0]).toHaveBeenCalledTimes(1);
      expect(clientCloses[1]).toHaveBeenCalledTimes(1);
      expect(server.activeChannelCount).toBe(0);
      expect(closeHookCount).toBe(2);

      // 3. Open 2 channels then server.close() -> atomic cleanup
      closeHookCount = 0;
      await setupServer({ channels });
      await client.initialize();
      await client.context.openChannel("ipab.test.slow");
      await client.context.openChannel("ipab.test.two");
      expect(server.activeChannelCount).toBe(2);
      await server.close();
      expect(server.activeChannelCount).toBe(0);
      expect(closeHookCount).toBe(2);
    });

    it("TC-16: preserves 100% legacy App compatibility alongside Layer 0 primitives (Plan A)", async () => {
      const bundleCid = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Legacy",
          entry: "doc.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/markdown" }),
        "doc.md": "# Legacy Doc",
      });
      const consoleHandlers = {
        query: vi.fn(() => Promise.resolve({ kind: "overview" })),
        refresh: vi.fn(() => Promise.resolve({ refreshed: true })),
        closePreview: vi.fn(() => Promise.resolve({ ticket: "t1" })),
        closeCommit: vi.fn(() => Promise.resolve({ status: "closing" })),
      };
      const reportOpenSession = vi.fn(() => Promise.resolve());

      await setupServer({
        resolveBundleReference: () =>
          Promise.resolve({ cid: bundleCid, targetCid: bundleCid }),
        consoleHandlers,
        reportOpenSession,
      });
      await client.initialize();

      // Capabilities include open-session and raw-block
      expect(client.context.capabilities.has("open-session")).toBe(true);
      expect(client.context.capabilities.has("raw-block")).toBe(true);

      // Legacy inspectBundle + readFile + readBlock
      const inspected = await client.context.inspectBundle("ipab://local/doc");
      expect(inspected.title).toBe("Legacy");
      const legacyText = await new Response(
        await client.context.readFile(bundleCid, "doc.md"),
      ).text();
      expect(legacyText).toBe("# Legacy Doc");
      const rawBlock = await client.context.readBlock(bundleCid);
      expect(rawBlock.byteLength).toBeGreaterThan(0);

      // Legacy output.writeFile + output.link coexist with Layer 0 put + get
      const fileCid = await client.context.output.writeFile(
        "legacy/a.txt",
        bytesStream([new TextEncoder().encode("legacy-write")]),
      );
      await client.context.output.link("legacy/b.txt", fileCid);
      const putCid = await client.context.put(
        "modern/c.txt",
        bytesStream([new TextEncoder().encode("modern-put")]),
      );
      const gotModern = await client.context.get(putCid);
      expect(gotModern.type).toBe("file");

      // Legacy systemConsole (retired explorerRead is no longer exposed on context)
      expect("explorerRead" in client.context).toBe(false);
      expect(await client.context.systemConsole?.query({ k: "o" })).toEqual({
        kind: "overview",
      });
      expect(await client.context.systemConsole?.refresh()).toEqual({
        refreshed: true,
      });
      expect(await client.context.systemConsole?.closePreview({})).toEqual({
        ticket: "t1",
      });
      expect(await client.context.systemConsole?.closeCommit({})).toEqual({
        status: "closing",
      });

      // Legacy Open 5 methods
      const outputOpen = new OutputSpace(work.store, owner, "abi-open-stage");
      output = outputOpen;
      await setupServer({ reportOpenSession });
      await client.initialize();
      await client.context.beginOpenSession(bundleCid);
      await client.context.reportOpenSession?.({
        sequence: 1,
        revision: 1,
        status: "open",
        inputCid: bundleCid,
        dirty: true,
        changedFromInput: true,
      });
      expect(reportOpenSession).toHaveBeenCalledTimes(1);
      const derived = await client.context.deriveBundle(bundleCid, {
        "doc.md": new TextEncoder().encode("# Updated"),
      });
      await client.context.submitBundleResult(derived);
      await client.context.cancelOpenSession();
    }, 20000);

    it("covers channel edge cases, pre-open queuing, buffer overflow, invalid payloads, and argument guards", async () => {
      // 1. Server channel pre-open queuing + server close on invalid payload + pre-listener buffer overflow
      let serverEnd: Parameters<KernelChannelHandler["onOpen"]>[0] | undefined;
      const queuedMessages: JsonRpcMessage[] = [];
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.queued",
          {
            maxFrameBytes: 4096,
            async onOpen(endpoint) {
              serverEnd = endpoint;
              // Send while open reply has not yet been emitted (queued in preOpenQueue)
              void endpoint.send({ jsonrpc: "2.0", method: "early" });
              await Promise.resolve();
            },
          },
        ],
        [
          "ipab.restricted",
          {
            requiredCapability: "secret-cap",
            onOpen() {},
          },
        ],
        [
          "ipab.overflow",
          {
            onOpen(endpoint) {
              serverEnd = endpoint;
            },
          },
        ],
      ]);

      await setupServer({
        channels,
        grantedCapabilities: new Set(["channels"]),
      });
      await client.initialize();

      // Argument guards on openChannel / put / readBlock
      await expect(client.context.openChannel("Bad Name!")).rejects.toThrow(
        IpabAbiError,
      );
      const aborted = new AbortController();
      aborted.abort(new Error("stop"));
      await expect(
        client.context.openChannel("ipab.queued", { signal: aborted.signal }),
      ).rejects.toMatchObject({ code: "OPERATION_ABORTED" });
      await expect(
        client.context.openChannel("ipab.unknown"),
      ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });
      await expect(
        client.context.openChannel("ipab.restricted"),
      ).rejects.toMatchObject({ code: "CHANNEL_FORBIDDEN" });
      await expect(
        client.context.put("../escape", { cid: appCid }),
      ).rejects.toThrow(IpabAbiError);
      await expect(
        client.context.put(
          "bad.txt",
          "not-a-stream" as unknown as OutputContent,
        ),
      ).rejects.toThrow(IpabAbiError);
      await expect(
        client.context.readBlock(appCid, { maxBytes: 0 }),
      ).rejects.toThrow(/1\.\.65536/);

      // Pre-open queued message delivery + duplicate open rejection
      const ch = await client.context.openChannel("ipab.queued", {
        metadata: { role: "test" },
      });
      ch.onMessage((msg) => queuedMessages.push(msg));
      await new Promise((r) => setTimeout(r, 20));
      expect(queuedMessages).toEqual([{ jsonrpc: "2.0", method: "early" }]);
      await expect(
        client.context.openChannel("ipab.queued"),
      ).rejects.toMatchObject({ code: "CHANNEL_ALREADY_OPEN" });

      // Invalid payload sent from client closes server channel
      const closedPromise = new Promise<string | undefined>((resolve) => {
        serverEnd?.onClose((reason) => {
          resolve(reason);
        });
      });
      transport.emit("message", {
        version: 1,
        kind: "channel.message",
        channelId: ch.channelId,
        payload: { bad: () => {} },
      });
      expect(await closedPromise).toBe("Invalid channel payload.");
      expect(serverEnd?.closed).toBe(true);
      await expect(
        serverEnd!.send({ jsonrpc: "2.0", method: "after-close" }),
      ).rejects.toMatchObject({ code: "CHANNEL_CLOSED" });
      // Closed endpoint listener registrations are no-ops
      serverEnd!.onMessage(() => {})();
      serverEnd!.onClose(() => {})();

      // Pre-listener buffer overflow closes server channel
      const ch2 = await client.context.openChannel("ipab.overflow");
      const overflowClosed = new Promise<string | undefined>((resolve) => {
        ch2.onClose((reason) => {
          resolve(reason);
        });
      });
      for (let i = 0; i <= IPAB_CHANNEL_PRE_LISTENER_BUFFER; i++) {
        transport.emit("message", {
          version: 1,
          kind: "channel.message",
          channelId: ch2.channelId,
          payload: { jsonrpc: "2.0", method: "flood", id: i },
        });
      }
      expect(await overflowClosed).toMatch(/overflow/i);
    }, 20000);

    it("rejects malformed IPC responses for get, put, and openChannel", async () => {
      const makeStubPort = (responder: (req: Request) => Reply): Port => {
        const emitter = new EventEmitter();
        return {
          send: (frame, cb) => {
            cb(null);
            if ("operation" in frame) {
              queueMicrotask(() => emitter.emit("message", responder(frame)));
            }
          },
          on: (event, listener) => {
            emitter.on(event, listener);
          },
          off: (event, listener) => {
            emitter.off(event, listener);
          },
        };
      };

      const stubResponses: unknown[] = [
        null, // invalid get response
        { type: "directory", cid: 123, entries: null }, // invalid directory response
        { type: "file", cid: 123 }, // invalid file response
        { type: "unknown" }, // unknown vfs type
        "", // invalid link CID response
        null, // invalid channelOpen response (non-object)
        { channelId: "", maxFrameBytes: 0 }, // invalid channelOpen fields
        { channelId: "ch-bad", maxFrameBytes: 4096, sessionId: "" },
        { channelId: "ch-bad", maxFrameBytes: 4096, sessionId: 7 },
        { channelId: "ch-old", maxFrameBytes: 4096 },
        {
          channelId: "ch-managed",
          maxFrameBytes: 4096,
          sessionId: "s-authority",
        },
      ];
      let idx = 0;
      const stubClient = createContext(
        makeStubPort((req) => {
          if (req.operation === "handshake") {
            return {
              version: 1,
              kind: "rpc.reply",
              id: req.id,
              result: {
                abiVersion: IPAB_ABI_VERSION,
                appCid,
                capabilities: ["channels"],
              },
            };
          }
          return {
            version: 1,
            kind: "rpc.reply",
            id: req.id,
            result: stubResponses[idx++],
          };
        }),
      );
      try {
        await stubClient.initialize();
        await expect(stubClient.context.get(appCid)).rejects.toMatchObject({
          code: "OPERATION_FAILED",
        });
        await expect(stubClient.context.get(appCid)).rejects.toMatchObject({
          code: "OPERATION_FAILED",
        });
        await expect(stubClient.context.get(appCid)).rejects.toMatchObject({
          code: "OPERATION_FAILED",
        });
        await expect(stubClient.context.get(appCid)).rejects.toMatchObject({
          code: "OPERATION_FAILED",
        });
        await expect(
          stubClient.context.put("a.txt", { cid: appCid }),
        ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
        await expect(
          stubClient.context.openChannel("ipab.bad1"),
        ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
        await expect(
          stubClient.context.openChannel("ipab.bad2"),
        ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
        await expect(
          stubClient.context.openChannel("ipab.bad3"),
        ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
        await expect(
          stubClient.context.openChannel("ipab.bad4"),
        ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
        const oldChannel = await stubClient.context.openChannel("ipab.old");
        expect(oldChannel.sessionId).toBeUndefined();
        const managed = await stubClient.context.openChannel("ipab.managed");
        expect(managed.sessionId).toBe("s-authority");
        expect(managed.sessionId).not.toBe(managed.channelId);
      } finally {
        stubClient.close();
      }
    });

    it("covers ContextServer channel backpressure, invalid payload, pre-listener replay, channelClose, and fatal frame guards", async () => {
      let serverEnd: Parameters<KernelChannelHandler["onOpen"]>[0] | undefined;
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.bp",
          {
            onOpen(endpoint) {
              serverEnd = endpoint;
            },
          },
        ],
        [
          "ipab.fail-open",
          {
            onOpen() {
              throw new Error("open failed");
            },
          },
        ],
      ]);
      await setupServer({
        channels,
        grantedCapabilities: new Set(["channels"]),
      });
      await client.initialize();

      // onOpen failure propagates and cleans up channel
      await expect(
        client.context.openChannel("ipab.fail-open"),
      ).rejects.toThrow(/open failed/);

      // Open channel, buffer a message before attaching server listener, then attach to replay
      const ch = await client.context.openChannel("ipab.bp");
      expect(serverEnd).toBeDefined();
      transport.emit("message", {
        version: 1,
        kind: "channel.message",
        channelId: ch.channelId,
        payload: { jsonrpc: "2.0", method: "buffered-1" },
      });
      const replayed: JsonRpcMessage[] = [];
      const unsub = serverEnd!.onMessage((m) => replayed.push(m));
      expect(replayed).toEqual([{ jsonrpc: "2.0", method: "buffered-1" }]);
      unsub();

      // Server endpoint.send with invalid payload -> CHANNEL_PAYLOAD_INVALID
      await expect(serverEnd!.send({ bad: () => {} })).rejects.toMatchObject({
        code: "CHANNEL_PAYLOAD_INVALID",
      });

      // Server endpoint.send backpressure when inFlight >= IPAB_CHANNEL_MAX_IN_FLIGHT
      const origSend = transport.send.bind(transport);
      const heldCallbacks: Array<(err: Error | null) => void> = [];
      transport.send = (
        frame:
          | Reply
          | ChannelMessageFrame
          | ChannelCloseFrame
          | ShutdownRequestFrame
          | ShutdownCancelFrame,
        cb?: (err: Error | null) => void,
      ) => {
        if ("kind" in frame && frame.kind === "channel.message") {
          if (cb) heldCallbacks.push(cb);
          return true;
        }
        return origSend(frame, cb);
      };

      const sends: Promise<void>[] = [];
      for (let i = 0; i < IPAB_CHANNEL_MAX_IN_FLIGHT; i++) {
        sends.push(serverEnd!.send({ jsonrpc: "2.0", method: "m", id: i }));
      }
      await expect(
        serverEnd!.send({ jsonrpc: "2.0", method: "overflow" }),
      ).rejects.toMatchObject({ code: "CHANNEL_BACKPRESSURE" });
      for (const cb of heldCallbacks) cb(null);
      await Promise.all(sends);
      transport.send = origSend;

      // channelClose RPC operation closes server channel cleanly
      const serverClosed = new Promise<string | undefined>((resolve) => {
        serverEnd!.onClose((reason) => {
          resolve(reason);
        });
      });
      transport.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 9001,
        operation: "channelClose",
        args: { channelId: ch.channelId, reason: "rpc-close" },
      });
      expect(await serverClosed).toBe("rpc-close");

      // Invalid frame triggers fatal callback
      transport.emit("message", "not-a-valid-frame");
      expect(fatal).toHaveBeenCalledTimes(1);

      // Duplicate in-flight request id triggers fatal callback
      const slowChannels = new Map<string, KernelChannelHandler>([
        [
          "ipab.slow",
          {
            async onOpen(_ep, { signal }) {
              await new Promise<void>((_, reject) => {
                signal.addEventListener("abort", () => {
                  reject(new Error("aborted"));
                });
              });
            },
          },
        ],
      ]);
      await setupServer({
        channels: slowChannels,
        grantedCapabilities: new Set(["channels"]),
      });
      transport.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 777,
        operation: "channelOpen",
        args: { name: "ipab.slow" },
      });
      transport.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 777,
        operation: "channelOpen",
        args: { name: "ipab.slow" },
      });
      expect(fatal).toHaveBeenCalledTimes(1);
      // Cancel request 777
      transport.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 778,
        operation: "cancel",
        args: 777,
      });
    });

    it("covers ContextHandler.handle direct error and fallback guards", async () => {
      const handlerNoCaps = new ContextHandler({
        store: work.store,
        owner,
        output,
        appCid,
        enableChannels: false,
      });
      const handlerWithCh = new ContextHandler({
        store: work.store,
        owner,
        output,
        appCid,
        enableChannels: true,
      });
      const sig = new AbortController().signal;

      await expect(
        handlerNoCaps.handle("channelOpen", {}, sig),
      ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });
      await expect(
        handlerNoCaps.handle("channelClose", {}, sig),
      ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });
      expect(await handlerWithCh.handle("channelClose", {}, sig)).toBeNull();

      await expect(
        handlerNoCaps.handle("get", { target: "" }, sig),
      ).rejects.toThrow(/1\.\.2048/);
      await expect(
        handlerNoCaps.handle("get", { target: "a".repeat(2049) }, sig),
      ).rejects.toThrow(/1\.\.2048/);
      await expect(
        handlerNoCaps.handle("get", { target: appCid, path: 123 }, sig),
      ).rejects.toThrow(/Invalid VFS path/);
      await expect(
        handlerNoCaps.handle("get", { target: "ipab://local/a" }, sig),
      ).rejects.toThrow(/URI resolution is unavailable/);
      await expect(
        handlerNoCaps.handle("get", { target: "not-a-cid" }, sig),
      ).rejects.toThrow(/Invalid VFS target CID/);

      await expect(
        handlerNoCaps.handle("explorerRead", { operation: "sources" }, sig),
      ).rejects.toThrow(/Unknown context operation/);
      const retiredExplorerReply = new Promise<unknown>((accept) => {
        transport.client.once("message", accept);
      });
      transport.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 5099,
        operation: "explorerRead",
        args: { operation: "sources" },
      });
      expect(await retiredExplorerReply).toMatchObject({
        id: 5099,
        error: "Unknown context operation.",
      });
      await expect(
        handlerNoCaps.handle("consoleQuery", {}, sig),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
      expect(
        await handlerNoCaps.handle("reportOpenSession", {}, sig),
      ).toBeNull();
      await expect(
        handlerNoCaps.handle("readBlock", { cid: 123, maxBytes: 0 }, sig),
      ).rejects.toThrow();
      await expect(
        handlerNoCaps.handle(
          "readBlock",
          { cid: appCid, maxBytes: 70000 },
          sig,
        ),
      ).rejects.toThrow(/1\.\.65536/);
      const storedCid = await importFiles(work.store, { "a.txt": "hello" });
      await expect(
        handlerNoCaps.handle("readBlock", { cid: storedCid, maxBytes: 1 }, sig),
      ).rejects.toThrow(/exceeds/i);
      const v0Cid = CID.parse(storedCid).toV0().toString();
      await expect(
        handlerNoCaps.handle("readBlock", { cid: v0Cid, maxBytes: 1024 }, sig),
      ).rejects.toThrow(/canonical CID/i);
      expect(
        (await handlerNoCaps.handle(
          "readBlock",
          { cid: storedCid, maxBytes: 1024 },
          sig,
        )) instanceof Uint8Array,
      ).toBe(true);
      await expect(
        handlerNoCaps.handle("deriveBundle", { inputCid: 123 }, sig),
      ).rejects.toThrow(/input CID/);
      await expect(
        handlerNoCaps.handle("beginOpenSession", { inputCid: 123 }, sig),
      ).rejects.toThrow(/exact CID/);
      await expect(
        handlerNoCaps.handle("submitBundleResult", { cid: 123 }, sig),
      ).rejects.toThrow(/exact CID/);
      await expect(
        handlerNoCaps.handle("readCancel", 99999, sig),
      ).rejects.toThrow(/Unknown read stream/);
      await expect(
        handlerNoCaps.handle("writeCancel", 99999, sig),
      ).rejects.toThrow(/Unknown write stream/);
      await expect(
        handlerNoCaps.handle("inspectBundle", { reference: "" }, sig),
      ).rejects.toThrow(/1\.\.2048/);
      await expect(
        handlerNoCaps.handle(
          "inspectBundle",
          { reference: appCid, swarm: 123 },
          sig,
        ),
      ).rejects.toThrow(/Invalid Bundle inspection Swarm/);
      await expect(
        handlerNoCaps.handle("inspectBundle", { reference: appCid }, sig),
      ).rejects.toThrow(/unavailable/);
      await expect(
        handlerNoCaps.handle("read", { rootCid: 123 }, sig),
      ).rejects.toThrow(/Invalid read request/);
      await expect(
        handlerNoCaps.handle("read", { rootCid: appCid, path: 123 }, sig),
      ).rejects.toThrow(/Invalid read request/);
      await expect(handlerNoCaps.handle("pull", 99999, sig)).rejects.toThrow(
        /Unknown read stream/,
      );
      await expect(
        handlerNoCaps.handle("write", { path: 123 }, sig),
      ).rejects.toThrow(/Invalid write path/);
      await expect(
        handlerNoCaps.handle(
          "chunk",
          { id: 99999, bytes: new Uint8Array([1]) },
          sig,
        ),
      ).rejects.toThrow(/Unknown write stream/);
      await expect(handlerNoCaps.handle("end", 99999, sig)).rejects.toThrow(
        /Unknown write stream/,
      );
      // Open a write stream, send invalid chunk bytes, then writeCancel it
      const writeId = (await handlerNoCaps.handle(
        "write",
        { path: "bad-chunk.bin" },
        sig,
      )) as number;
      await expect(
        handlerNoCaps.handle("chunk", { id: writeId, bytes: "not-bytes" }, sig),
      ).rejects.toThrow();
      await expect(
        handlerNoCaps.handle(
          "chunk",
          { id: writeId, bytes: new Uint8Array(CHUNK_BYTES + 1) },
          sig,
        ),
      ).rejects.toThrow();
      expect(
        await handlerNoCaps.handle("writeCancel", writeId, sig),
      ).toBeNull();
      // Open a read stream and readCancel it
      const readId = (await handlerNoCaps.handle(
        "read",
        { rootCid: storedCid, path: "a.txt" },
        sig,
      )) as number;
      expect(await handlerNoCaps.handle("readCancel", readId, sig)).toBeNull();
      await expect(
        handlerNoCaps.handle("link", { path: 123, rootCid: 456 }, sig),
      ).rejects.toThrow();
      await expect(
        handlerNoCaps.handle("unknownOp", {}, sig),
      ).rejects.toThrow();

      // ContextHandler getOpenTarget & saveOpenTarget branches
      expect(await handlerNoCaps.handle("getOpenTarget", null, sig)).toBeNull();
      await expect(
        handlerNoCaps.handle(
          "saveOpenTarget",
          { cid: "bafy-2", expectCid: "bafy-1" },
          sig,
        ),
      ).rejects.toThrow("writable open target");

      const handlerWithTarget = new ContextHandler({
        store: work.store,
        owner,
        output: new OutputSpace(work.store, owner, "output"),
        appCid: storedCid,
        getOpenTarget: () =>
          Promise.resolve({
            uri: "ipab://local/t",
            writable: true,
            baseCid: "bafy-1",
          }),
        saveOpenTarget: ({ cid, expectCid }) =>
          Promise.resolve({
            status: "saved",
            uri: "ipab://local/t",
            cid,
            previousCid: expectCid,
          }),
      });
      expect(
        await handlerWithTarget.handle("getOpenTarget", null, sig),
      ).toEqual({
        uri: "ipab://local/t",
        writable: true,
        baseCid: "bafy-1",
      });
      await expect(
        handlerWithTarget.handle(
          "saveOpenTarget",
          { cid: "", expectCid: "bafy-1" },
          sig,
        ),
      ).rejects.toThrow("non-empty cid and expectCid");
      await expect(
        handlerWithTarget.handle(
          "saveOpenTarget",
          { cid: "bafy-2", expectCid: "" },
          sig,
        ),
      ).rejects.toThrow("non-empty cid and expectCid");
      expect(
        await handlerWithTarget.handle(
          "saveOpenTarget",
          { cid: "bafy-2", expectCid: "bafy-1" },
          sig,
        ),
      ).toEqual({
        status: "saved",
        uri: "ipab://local/t",
        cid: "bafy-2",
        previousCid: "bafy-1",
      });
      await handlerWithTarget.close();

      await handlerNoCaps.close();
      await handlerWithCh.close();
    });

    it("bridges missing blocks via ensureCidAvailable across get, read, readBlock, deriveBundle, beginOpenSession, and partial-DAG retain retry", async () => {
      const source = await fixture();
      const testOutput = new OutputSpace(
        work.store,
        owner,
        "ensure-cid-output",
      );
      const sig = new AbortController().signal;
      try {
        const noteSchema = {
          contentType: "application/json",
          schema: {
            type: "object",
            properties: { body: { type: "string" } },
            required: ["body"],
          },
        };
        const bundleA = await importFiles(source.store, {
          ".bundle.yaml":
            "title: Remote A\ndescription: A\nentry: data.json\ntype: type.json\n",
          "type.json": JSON.stringify(noteSchema),
          "data.json": JSON.stringify({ body: "hello-a" }),
        });
        const bundleB = await importFiles(source.store, {
          ".bundle.yaml":
            "title: Remote B\ndescription: B\nentry: data.json\ntype: type.json\n",
          "type.json": JSON.stringify(noteSchema),
          "data.json": JSON.stringify({ body: "hello-b" }),
        });
        const standaloneBlock = await importFiles(source.store, {
          "only.txt": "raw-leaf-content",
        });

        const copyDagFromSource = async (
          root: string,
          opts?: { readonly skipChild?: string },
        ): Promise<void> => {
          const seen = new Set<string>();
          const walk = async (cidStr: string): Promise<void> => {
            const cid = CID.parse(cidStr).toV1();
            const key = cid.toString();
            if (seen.has(key) || opts?.skipChild === key) return;
            seen.add(key);
            const bytes = await source.store.block.get(key);
            await work.store.put(cid, bytes);
            const node = await source.store.read(key);
            if (node.type === "directory") {
              for await (const entry of node.entries()) {
                await walk(entry.cid.toV1().toString());
              }
            }
          };
          await walk(root);
        };

        // Find data.json child CID of bundleB so we can simulate root present + missing child block.
        const dirB = await source.store.read(bundleB);
        let dataJsonCidB = "";
        if (dirB.type === "directory") {
          for await (const entry of dirB.entries()) {
            if (entry.name === "data.json") {
              dataJsonCidB = entry.cid.toV1().toString();
            }
          }
        }
        expect(dataJsonCidB).not.toBe("");

        const calls: Array<{ cid: string; force: boolean }> = [];
        const ensureCidAvailable = vi.fn(
          async (
            cid: string,
            signal: AbortSignal,
            options?: { readonly force?: boolean },
          ) => {
            signal.throwIfAborted();
            const canonical = CID.parse(cid).toV1().toString();
            calls.push({ cid: canonical, force: Boolean(options?.force) });
            if (canonical === bundleA) {
              await copyDagFromSource(bundleA);
              return;
            }
            if (canonical === bundleB) {
              // First non-force attempt leaves data.json missing to trigger partial-DAG retain retry.
              await copyDagFromSource(
                bundleB,
                options?.force ? undefined : { skipChild: dataJsonCidB },
              );
              return;
            }
            if (canonical === standaloneBlock) {
              await copyDagFromSource(standaloneBlock);
              return;
            }
            throw new Error("remote_not_found");
          },
        );

        const handler = new ContextHandler({
          store: work.store,
          owner,
          output: testOutput,
          appCid,
          ensureCidAvailable,
        });

        // 1. Bare-CID get bridges bundleA on demand.
        const dirRes = (await handler.handle(
          "get",
          { target: bundleA },
          sig,
        )) as { type: string; cid: string; entries: Array<{ name: string }> };
        expect(dirRes.type).toBe("directory");
        expect(dirRes.cid).toBe(bundleA);
        expect(dirRes.entries.map((e) => e.name).sort()).toEqual([
          ".bundle.yaml",
          "data.json",
          "type.json",
        ]);

        // 2. Partial DAG (root present, child missing) retries with force=true and succeeds on read.
        const readId = (await handler.handle(
          "read",
          { rootCid: bundleB, path: "data.json" },
          sig,
        )) as number;
        const chunks: Uint8Array[] = [];
        for (;;) {
          const chunk = (await handler.handle(
            "pull",
            readId,
            sig,
          )) as Uint8Array | null;
          if (!chunk) break;
          chunks.push(chunk);
        }
        expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({
          body: "hello-b",
        });
        expect(calls.some((c) => c.cid === bundleB && c.force === true)).toBe(
          true,
        );

        // 3. readBlock bridges missing block on demand.
        const rawBytes = (await handler.handle(
          "readBlock",
          { cid: standaloneBlock, maxBytes: 65536 },
          sig,
        )) as Uint8Array;
        expect(rawBytes.byteLength).toBeGreaterThan(0);

        // 4. deriveBundle and beginOpenSession bridge/tolerate CIDs without breaking validation.
        const derivedCid = (await handler.handle(
          "deriveBundle",
          {
            inputCid: bundleA,
            replacements: {
              "data.json": new TextEncoder().encode(
                JSON.stringify({ body: "derived-a" }),
              ),
            },
          },
          sig,
        )) as string;
        expect(CID.parse(derivedCid).toV1().toString()).toBe(derivedCid);
        expect(
          await handler.handle("beginOpenSession", { inputCid: bundleB }, sig),
        ).toBeNull();

        // 5. Unknown CID still surfaces standard missing_block / retention_unfinished failure.
        const missingCid = await importFiles(source.store, {
          "ghost.txt": "never-bridged",
        });
        await expect(
          handler.handle("get", { target: missingCid }, sig),
        ).rejects.toThrow(/missing_block|Retention hints are unfinished/i);

        await handler.close();
      } finally {
        await source.cleanup();
      }
    });

    it("covers createContext getOpenTarget and saveOpenTarget response validation and error mapping", async () => {
      let nextReply: { result?: unknown; error?: string; errorCode?: string } =
        { result: null };
      const emitter = new EventEmitter();
      const port: Port = {
        send(frame: unknown) {
          const req = frame as Request;
          queueMicrotask(() => {
            if (nextReply.error !== undefined) {
              emitter.emit("message", {
                version: IPAB_ABI_VERSION,
                kind: "rpc.reply",
                id: req.id,
                error: nextReply.error,
                ...(nextReply.errorCode !== undefined
                  ? { errorCode: nextReply.errorCode }
                  : {}),
              });
            } else {
              emitter.emit("message", {
                version: IPAB_ABI_VERSION,
                kind: "rpc.reply",
                id: req.id,
                result: nextReply.result,
              });
            }
          });
          return true;
        },
        on(
          event: "message" | "disconnect",
          listener: (...args: unknown[]) => void,
        ) {
          emitter.on(event, listener);
          return this;
        },
        off(
          event: "message" | "disconnect",
          listener: (...args: unknown[]) => void,
        ) {
          emitter.off(event, listener);
          return this;
        },
      };

      const { context } = createContext(port);

      // getOpenTarget: null, invalid non-object, array, missing fields, valid descriptor
      nextReply = { result: null };
      expect(await context.getOpenTarget!()).toBeNull();

      for (const bad of [
        "str",
        [1],
        { uri: 1, writable: true, baseCid: "c" },
      ]) {
        nextReply = { result: bad };
        await expect(context.getOpenTarget!()).rejects.toThrow(
          "Invalid getOpenTarget response",
        );
      }

      nextReply = {
        result: { uri: "ipab://local/a", writable: true, baseCid: "bafy-1" },
      };
      expect(await context.getOpenTarget!()).toEqual({
        uri: "ipab://local/a",
        writable: true,
        baseCid: "bafy-1",
      });

      // saveOpenTarget: empty params, rpc error mapping, invalid responses, saved, conflict (string & null remoteCid)
      await expect(
        context.saveOpenTarget!({ cid: "", expectCid: "bafy-1" }),
      ).rejects.toThrow("requires non-empty cid and expectCid");
      await expect(
        context.saveOpenTarget!({ cid: "bafy-2", expectCid: "" }),
      ).rejects.toThrow("requires non-empty cid and expectCid");

      nextReply = { error: "target denied", errorCode: "CAPABILITY_DENIED" };
      await expect(
        context.saveOpenTarget!({ cid: "bafy-2", expectCid: "bafy-1" }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });

      for (const bad of [null, "bad", [1], { status: "unknown" }]) {
        nextReply = { result: bad };
        await expect(
          context.saveOpenTarget!({ cid: "bafy-2", expectCid: "bafy-1" }),
        ).rejects.toThrow("Invalid saveOpenTarget response");
      }

      nextReply = {
        result: {
          status: "saved",
          uri: "ipab://local/a",
          cid: "bafy-2",
          previousCid: "bafy-1",
        },
      };
      expect(
        await context.saveOpenTarget!({ cid: "bafy-2", expectCid: "bafy-1" }),
      ).toEqual({
        status: "saved",
        uri: "ipab://local/a",
        cid: "bafy-2",
        previousCid: "bafy-1",
      });

      nextReply = {
        result: {
          status: "conflict",
          uri: "ipab://local/a",
          baseCid: "bafy-1",
          localCid: "bafy-2",
          remoteCid: "bafy-3",
        },
      };
      expect(
        await context.saveOpenTarget!({ cid: "bafy-2", expectCid: "bafy-1" }),
      ).toEqual({
        status: "conflict",
        uri: "ipab://local/a",
        baseCid: "bafy-1",
        localCid: "bafy-2",
        remoteCid: "bafy-3",
      });

      nextReply = {
        result: {
          status: "conflict",
          uri: "ipab://local/a",
          baseCid: "bafy-1",
          localCid: "bafy-2",
          remoteCid: null,
        },
      };
      expect(
        await context.saveOpenTarget!({ cid: "bafy-2", expectCid: "bafy-1" }),
      ).toEqual({
        status: "conflict",
        uri: "ipab://local/a",
        baseCid: "bafy-1",
        localCid: "bafy-2",
        remoteCid: null,
      });
    });
  },
);

describe(
  "Layer 0 graceful shutdown negotiation on ContextServer (TC-06)",
  { tags: ["unit", "mock"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;
    let state: State;
    let owner: Ownership;
    let output: OutputSpace;
    let transport: MockIpcTransport;
    let server: ContextServer;
    let client: ReturnType<typeof createContext>;
    let fatal: ReturnType<typeof vi.fn<(error: Error) => void>>;
    const appCid = appSchemaCid.toString();

    async function setupServer(): Promise<void> {
      client.close();
      await server.close();
      transport = new MockIpcTransport();
      fatal = vi.fn();
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid,
      });
      client = createContext(transport.port());
    }

    beforeEach(async () => {
      work = await fixture();
      state = new State(work.stateDir);
      owner = await Ownership.create(
        state,
        work.store,
        "shutdown-ipc",
        "shutdown-stage",
      );
      output = new OutputSpace(work.store, owner, "shutdown-stage");
      transport = new MockIpcTransport();
      fatal = vi.fn();
      server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        fatal,
        appCid,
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

    it("deduplicates shutdown requests and settles superseded callers without accepting concurrent child shutdown", async () => {
      await client.initialize();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      client.context.onShutdownRequest(async () => {
        entered();
        await gate;
        return { accepted: true };
      });
      const first = server.requestShutdown({
        requestId: "superseded",
        reason: "user_close",
        graceMs: Number.NaN,
      });
      await started;
      const beforeDuplicate = transport.sentToClient.length;
      const duplicate = server.requestShutdown({
        requestId: "superseded",
        reason: "user_close",
        graceMs: 2000,
      });
      expect(transport.sentToClient).toHaveLength(beforeDuplicate);
      const replacement = server.requestShutdown({
        requestId: "replacement",
        reason: "daemon_shutdown",
        graceMs: 2000,
      });
      await expect(first).resolves.toBeNull();
      await expect(duplicate).resolves.toBeNull();
      await expect(replacement).resolves.toMatchObject({
        requestId: "replacement",
        decision: "rejected",
        code: "SHUTDOWN_IN_PROGRESS",
      });
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(
        server.requestShutdown({
          requestId: "after-supersession",
          reason: "user_close",
          graceMs: 2000,
        }),
      ).resolves.toMatchObject({
        requestId: "after-supersession",
        decision: "accepted",
      });
      expect(fatal).not.toHaveBeenCalled();
    });

    it("settles a failed shutdown send and makes disconnected cancellation safe", async () => {
      await client.initialize();
      client.context.onShutdownRequest(() => ({ accepted: true }));
      vi.spyOn(transport, "send").mockImplementationOnce((_frame, callback) => {
        callback?.(new Error("Shutdown IPC send failed."));
        return false;
      });
      await expect(
        server.requestShutdown({
          requestId: "failed-send",
          reason: "user_close",
          graceMs: 2000,
        }),
      ).resolves.toBeNull();
      await expect(
        server.requestShutdown({
          requestId: "after-send-error",
          reason: "user_close",
          graceMs: 2000,
        }),
      ).resolves.toMatchObject({ decision: "accepted" });
      transport.disconnect();
      const sentBeforeCancel = transport.sentToClient.length;
      server.cancelShutdown("after-disconnect");
      await server.close();
      server.cancelShutdown("after-close");
      expect(transport.sentToClient).toHaveLength(sentBeforeCancel);
      expect(fatal).not.toHaveBeenCalled();
    });

    it("TC-06 (ContextServer): advertises shutdown-negotiation, tracks client capabilities/open-session, intercepts ShutdownResponseFrame, and drops stale replies", async () => {
      // 1. Handshake with new child declaring clientCapabilities: ["shutdown-negotiation"]
      expect(server.supportsShutdownNegotiation).toBe(false);
      expect(server.hasActivatedOpenSession).toBe(false);

      await client.initialize();
      expect(
        client.context.capabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY),
      ).toBe(true);
      expect(hasShutdownNegotiation(client.context)).toBe(true);
      expect(server.supportsShutdownNegotiation).toBe(true);

      // Handshake with legacy child omitting clientCapabilities
      const legacyReply = await new Promise<Reply>((resolve) => {
        const listener = (frame: unknown) => {
          if (
            frame &&
            typeof frame === "object" &&
            "id" in frame &&
            (frame as Reply).id === 8101
          ) {
            transport.client.off("message", listener);
            resolve(frame as Reply);
          }
        };
        transport.client.on("message", listener);
        transport.emit("message", {
          version: 1,
          kind: "rpc.request",
          id: 8101,
          operation: "handshake",
          args: { clientAbiVersion: 1 },
        } satisfies Request);
      });
      expect(
        (legacyReply.result as { capabilities: string[] }).capabilities,
      ).toContain(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
      expect(server.supportsShutdownNegotiation).toBe(false);

      // Re-initialize modern client so supportsShutdownNegotiation returns to true
      await client.initialize();
      expect(server.supportsShutdownNegotiation).toBe(true);

      // Track hasActivatedOpenSession when beginOpenSession succeeds
      const bundleCid = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Open Test",
          entry: "doc.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/markdown" }),
        "doc.md": "# Doc",
      });
      await client.context.beginOpenSession(bundleCid);
      expect(server.hasActivatedOpenSession).toBe(true);

      // 2. requestShutdown + matching ShutdownResponseFrame (end-to-end through createContext)
      client.context.onShutdownRequest((req) => ({
        accepted: true,
        code: "CLEAN_CLOSE",
        reason: `closed:${req.reason}`,
      }));
      const resp1 = await server.requestShutdown({
        requestId: "req-1",
        reason: "user_close",
        graceMs: 2000,
        requestedAt: "2026-12-14T15:00:00.000Z",
      });
      expect(resp1).toEqual({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-1",
        decision: "accepted",
        code: "CLEAN_CLOSE",
        reason: "closed:user_close",
      });
      expect(fatal).not.toHaveBeenCalled();

      // 3. cancelShutdown sends ShutdownCancelFrame, settles pending waiter to null, and drops late/stale responses
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let slowEntered!: () => void;
      const slowStarted = new Promise<void>((resolve) => {
        slowEntered = resolve;
      });
      const unsubSlow = client.context.onShutdownRequest(async () => {
        slowEntered();
        await slowGate;
        return { accepted: true, code: "TOO_LATE" };
      });

      const pending2 = server.requestShutdown({
        requestId: "req-2",
        reason: "idle_timeout",
        graceMs: 2000,
        requestedAt: "2026-12-14T15:00:01.000Z",
      });
      await slowStarted;
      server.cancelShutdown("req-2");
      expect(await pending2).toBeNull();
      expect(
        transport.sentToClient.some(
          (f) =>
            "kind" in f &&
            f.kind === "lifecycle.shutdown.cancel" &&
            f.requestId === "req-2",
        ),
      ).toBe(true);
      releaseSlow();
      unsubSlow();

      // Emit late response for req-2 and completely unknown req-stale -> silently dropped, no fatal error
      transport.emit("message", {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-2",
        decision: "accepted",
      } satisfies ShutdownResponseFrame);
      transport.emit("message", {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-stale",
        decision: "rejected",
        code: "STALE",
        reason: "stale reply",
      } satisfies ShutdownResponseFrame);
      expect(fatal).not.toHaveBeenCalled();

      // Subsequent req-3 resolves cleanly without pollution
      const resp3 = await server.requestShutdown({
        requestId: "req-3",
        reason: "daemon_shutdown",
        graceMs: 2000,
      });
      expect(resp3).toEqual({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-3",
        decision: "accepted",
        code: "CLEAN_CLOSE",
        reason: "closed:daemon_shutdown",
      });

      // 4. Aborting signal passed to requestShutdown cancels and resolves to null
      let releaseAbortTest!: () => void;
      const abortTestGate = new Promise<void>((resolve) => {
        releaseAbortTest = resolve;
      });
      let abortTestEntered!: () => void;
      const abortTestStarted = new Promise<void>((resolve) => {
        abortTestEntered = resolve;
      });
      const unsubAbort = client.context.onShutdownRequest(async () => {
        abortTestEntered();
        await abortTestGate;
        return { accepted: true };
      });
      const ac = new AbortController();
      const pendingAbort = server.requestShutdown({
        requestId: "req-abort",
        reason: "user_close",
        graceMs: 2000,
        signal: ac.signal,
      });
      await abortTestStarted;
      ac.abort(new Error("caller aborted"));
      expect(await pendingAbort).toBeNull();
      expect(
        transport.sentToClient.some(
          (f) =>
            "kind" in f &&
            f.kind === "lifecycle.shutdown.cancel" &&
            f.requestId === "req-abort",
        ),
      ).toBe(true);
      releaseAbortTest();
      unsubAbort();

      // Pre-aborted signal returns null immediately without sending a frame
      const preAborted = new AbortController();
      preAborted.abort();
      const sentBefore = transport.sentToClient.length;
      expect(
        await server.requestShutdown({
          requestId: "req-preaborted",
          reason: "user_close",
          graceMs: 2000,
          signal: preAborted.signal,
        }),
      ).toBeNull();
      expect(transport.sentToClient).toHaveLength(sentBefore);

      // 5. Child disconnect settles pending requestShutdown to null (no hang)
      let disconnectEntered!: () => void;
      const disconnectStarted = new Promise<void>((resolve) => {
        disconnectEntered = resolve;
      });
      client.context.onShutdownRequest(async () => {
        disconnectEntered();
        await new Promise<void>(() => {});
      });
      const pendingDisconnect = server.requestShutdown({
        requestId: "req-disconnect",
        reason: "user_close",
        graceMs: 2000,
      });
      await disconnectStarted;
      transport.disconnect();
      expect(await pendingDisconnect).toBeNull();
      // Disconnected server returns null immediately on further requestShutdown
      expect(
        await server.requestShutdown({
          requestId: "req-after-disconnect",
          reason: "user_close",
          graceMs: 2000,
        }),
      ).toBeNull();
      expect(fatal).not.toHaveBeenCalled();

      // 6. server.close() settles pending requestShutdown to null (no hang)
      await setupServer();
      await client.initialize();
      let closeEntered!: () => void;
      const closeStarted = new Promise<void>((resolve) => {
        closeEntered = resolve;
      });
      client.context.onShutdownRequest(async () => {
        closeEntered();
        await new Promise<void>(() => {});
      });
      const pendingClose = server.requestShutdown({
        requestId: "req-close",
        reason: "daemon_shutdown",
        graceMs: 2000,
      });
      await closeStarted;
      await server.close();
      expect(await pendingClose).toBeNull();
      expect(fatal).not.toHaveBeenCalled();
    });
  },
);
