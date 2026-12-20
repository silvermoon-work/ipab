import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { IpabAbiError } from "@ipab/app-protocol";
import { openBundle } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { createContext, type Port, type Request } from "../src/context.js";
import { HostError } from "../src/errors.js";
import { Ownership } from "../src/history.js";
import { ContextHandler, ContextServer } from "../src/ipc.js";
import { OutputSpace, deriveBundle } from "../src/space.js";
import { State } from "../src/state.js";

const utf8 = new TextEncoder();

const noteType = {
  contentType: "application/json",
  schema: { type: "object" },
} as const;

function createDeferred<T = void>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

describe(
  "BUG-033: OutputSpace Open cancellation signal semantics",
  { tags: ["unit"] },
  () => {
    const fakeStore = {} as unknown as IpfsStore;
    const fakeOwner = {} as unknown as Ownership;

    it("makes cancelOpenSession sticky and idempotent while preserving finalize fault semantics", async () => {
      const output = new OutputSpace(fakeStore, fakeOwner, "run-1");
      expect(output.openCancellationSignal.aborted).toBe(false);

      const combinedBefore = output.deriveSignal();
      expect(combinedBefore.aborted).toBe(false);

      output.cancelOpenSession();
      expect(output.openCancellationSignal.aborted).toBe(true);
      expect(combinedBefore.aborted).toBe(true);

      const firstReason: unknown = output.openCancellationSignal.reason;
      expect(firstReason).toBeInstanceOf(HostError);
      expect(firstReason).toMatchObject({
        code: "OPERATION_ABORTED",
        exitCode: 1,
        phase: "execution",
      });

      // Repeated cancelOpenSession is idempotent and preserves the exact first abort reason.
      output.cancelOpenSession();
      expect(output.openCancellationSignal.reason).toBe(firstReason);
      expect(output.deriveSignal().reason).toBe(firstReason);

      // Finalize still throws the existing CANCELLED/130 fault.
      await expect(output.finalize()).rejects.toMatchObject({
        code: "CANCELLED",
        exitCode: 130,
        phase: "execution",
      });
    });

    it("preserves an earlier first fault on finalize while still aborting Open derivation", async () => {
      const output = new OutputSpace(fakeStore, fakeOwner, "run-fault");
      const earlier = new HostError(
        "Earlier run fault.",
        1,
        "OPERATION_FAILED",
        "execution",
      );
      output.fail(earlier);
      output.cancelOpenSession();

      expect(output.openCancellationSignal.aborted).toBe(true);
      expect(output.openCancellationSignal.reason).toMatchObject({
        code: "OPERATION_ABORTED",
        exitCode: 1,
        phase: "execution",
      });
      await expect(output.finalize()).rejects.toBe(earlier);
    });

    it("keeps independent runs isolated and preserves request-only abort without cancelling Open", () => {
      const runA = new OutputSpace(fakeStore, fakeOwner, "run-a");
      const runB = new OutputSpace(fakeStore, fakeOwner, "run-b");

      const reqController = new AbortController();
      const reqReason = new Error("caller cancelled single derive");
      const reqSignal = runB.deriveSignal(reqController.signal);

      runA.cancelOpenSession();
      expect(runA.openCancellationSignal.aborted).toBe(true);
      expect(runB.openCancellationSignal.aborted).toBe(false);
      expect(reqSignal.aborted).toBe(false);

      reqController.abort(reqReason);
      expect(reqSignal.aborted).toBe(true);
      expect(reqSignal.reason).toBe(reqReason);
      // Request-only abort must not cancel the shared Open session.
      expect(runB.openCancellationSignal.aborted).toBe(false);
      expect(runB.deriveSignal().aborted).toBe(false);
    });
  },
);

describe(
  "BUG-033: shared-OutputSpace cancellation across both IPC paths",
  { tags: ["mock"] },
  () => {
    let work: string;
    let state: State;
    let store: IpfsStore;
    let owner: Ownership;
    let bundleCid: string;

    beforeEach(async () => {
      await mkdir(resolve(".test-work"), { recursive: true });
      work = await mkdtemp(join(resolve(".test-work"), "open-cancel-"));
      state = new State(join(work, "state"));
      store = new IpfsStore({
        backend: "local",
        dataDir: join(work, "blocks"),
      });
      owner = await Ownership.create(state, store, "run-owner", "run-session");

      const seed = new OutputSpace(store, owner, "seed-bundle");
      await seed.write(
        ".bundle.yaml",
        ReadableStream.from([
          utf8.encode(
            'title: "Cancel Test"\nentry: "entry.json"\ntype: ".bundle-type.yaml"\n',
          ),
        ]),
      );
      await seed.write(
        ".bundle-type.yaml",
        ReadableStream.from([utf8.encode(JSON.stringify(noteType))]),
      );
      await seed.write(
        "entry.json",
        ReadableStream.from([utf8.encode(JSON.stringify({ v: 1 }))]),
      );
      bundleCid = await seed.finalize();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await owner.release();
      await store.close();
      state.close();
      await rm(work, { recursive: true, force: true });
    });

    it("refuses deriveBundle in second ContextHandler before store reads while keeping read RPCs usable", async () => {
      const sharedOutput = new OutputSpace(store, owner, "shared-run");
      const provenance: string[] = [];
      const ensureCidAvailable = vi.fn(async () => {});

      const childHandler = new ContextHandler({
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        ensureCidAvailable,
        onDerivedBundle: (cid) => provenance.push(cid),
      });
      const httpHandler = new ContextHandler({
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        ensureCidAvailable,
        onDerivedBundle: (cid) => provenance.push(cid),
      });

      const liveSignal = new AbortController().signal;
      await childHandler.handle(
        "beginOpenSession",
        { inputCid: bundleCid },
        liveSignal,
      );

      // Qualify derive before cancellation on the HTTP handler.
      const beforeCid = await httpHandler.handle(
        "deriveBundle",
        { inputCid: bundleCid, replacements: {} },
        liveSignal,
      );
      expect(typeof beforeCid).toBe("string");
      expect(provenance).toHaveLength(1);

      // Cancel via child handler; HTTP handler must reject before decoding args or reading store.
      await childHandler.handle("cancelOpenSession", null, liveSignal);

      const getSpy = vi.spyOn(store.block, "get");
      const readSpy = vi.spyOn(store, "read");
      ensureCidAvailable.mockClear();

      // Even malformed args are rejected with OPERATION_ABORTED before decoding/reading.
      await expect(
        httpHandler.handle("deriveBundle", "not-an-object", liveSignal),
      ).rejects.toMatchObject({
        code: "OPERATION_ABORTED",
        exitCode: 1,
        phase: "execution",
      });
      await expect(
        httpHandler.handle(
          "deriveBundle",
          { inputCid: bundleCid, replacements: {} },
          liveSignal,
        ),
      ).rejects.toMatchObject({
        code: "OPERATION_ABORTED",
        exitCode: 1,
        phase: "execution",
      });
      expect(getSpy).not.toHaveBeenCalled();
      expect(readSpy).not.toHaveBeenCalled();
      expect(ensureCidAvailable).not.toHaveBeenCalled();
      expect(provenance).toHaveLength(1);

      // Read RPCs remain functional after Open cancellation.
      const blockBytes = await httpHandler.handle(
        "readBlock",
        { cid: bundleCid, maxBytes: 65536 },
        liveSignal,
      );
      expect(blockBytes).toBeInstanceOf(Uint8Array);
      expect((blockBytes as Uint8Array).byteLength).toBeGreaterThan(0);
    });

    it("aborts an in-flight derivation paused during stageBlocks without finalize, provenance, or leaked temp hold", async () => {
      const sharedOutput = new OutputSpace(store, owner, "shared-stage-pause");
      const provenance: string[] = [];

      const handlerA = new ContextHandler({
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        onDerivedBundle: (cid) => provenance.push(cid),
      });
      const handlerB = new ContextHandler({
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        onDerivedBundle: (cid) => provenance.push(cid),
      });

      const enteredStage = createDeferred();
      const releaseStage = createDeferred();
      const finishSpy = vi.spyOn(store, "finishImport");
      vi.spyOn(store, "stageBlocks").mockImplementation(async () => {
        enteredStage.resolve();
        await releaseStage.promise;
      });

      const liveSignal = new AbortController().signal;
      await handlerA.handle(
        "beginOpenSession",
        { inputCid: bundleCid },
        liveSignal,
      );

      const derivePromise = handlerB.handle(
        "deriveBundle",
        {
          inputCid: bundleCid,
          replacements: { "entry.json": utf8.encode(JSON.stringify({ v: 2 })) },
        },
        liveSignal,
      );

      await enteredStage.promise;
      await handlerA.handle("cancelOpenSession", null, liveSignal);
      releaseStage.resolve();

      await expect(derivePromise).rejects.toMatchObject({
        code: "OPERATION_ABORTED",
        exitCode: 1,
        phase: "execution",
      });
      expect(finishSpy).not.toHaveBeenCalled();
      expect(provenance).toHaveLength(0);
      expect(
        state.holds().filter((h) => h.owner.includes(":derive:")),
      ).toHaveLength(0);
    });

    it("aborts an in-flight derivation paused during final owner retain without provenance or retained root", async () => {
      const sharedOutput = new OutputSpace(store, owner, "shared-retain-pause");
      const provenance: string[] = [];

      const handlerA = new ContextHandler({
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        onDerivedBundle: (cid) => provenance.push(cid),
      });
      const handlerB = new ContextHandler({
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        onDerivedBundle: (cid) => provenance.push(cid),
      });

      const enteredOwnerRetain = createDeferred();
      const releaseOwnerRetain = createDeferred();
      const origRetain = store.retain.bind(store);
      let retainedCandidate: string | undefined;
      vi.spyOn(store, "retain").mockImplementation(
        async (targetOwner, roots, options) => {
          if (
            targetOwner === owner.owner &&
            roots.some((r) => r !== bundleCid)
          ) {
            retainedCandidate = roots.find((r) => r !== bundleCid);
            enteredOwnerRetain.resolve();
            await releaseOwnerRetain.promise;
            return;
          }
          return origRetain(targetOwner, roots, options);
        },
      );

      const liveSignal = new AbortController().signal;
      await handlerA.handle(
        "beginOpenSession",
        { inputCid: bundleCid },
        liveSignal,
      );

      const derivePromise = handlerB.handle(
        "deriveBundle",
        {
          inputCid: bundleCid,
          replacements: { "entry.json": utf8.encode(JSON.stringify({ v: 3 })) },
        },
        liveSignal,
      );

      await enteredOwnerRetain.promise;
      await handlerA.handle("cancelOpenSession", null, liveSignal);
      releaseOwnerRetain.resolve();

      await expect(derivePromise).rejects.toMatchObject({
        code: "OPERATION_ABORTED",
        exitCode: 1,
        phase: "execution",
      });
      expect(retainedCandidate).toBeDefined();
      expect(owner.hasRetained(retainedCandidate!)).toBe(false);
      expect(provenance).toHaveLength(0);
      expect(
        state.holds().filter((h) => h.owner.includes(":derive:")),
      ).toHaveLength(0);
    });

    it("maps post-cancel child IPC deriveBundle to IpabAbiError(OPERATION_ABORTED) and keeps non-Open derivation working", async () => {
      // Non-Open derivation still works without calling beginOpenSession.
      const nonOpenCid = await deriveBundle(
        bundleCid,
        { "entry.json": utf8.encode(JSON.stringify({ v: 4 })) },
        store,
        owner,
      );
      const nonOpen = await openBundle(CID.parse(nonOpenCid), {
        resolveCid: (cid, opts) => store.block.get(cid.toV1().toString(), opts),
      });
      expect(nonOpen.files).toContain("entry.json");

      // Child ContextServer <-> createContext ABI error mapping after cancelOpenSession.
      const sharedOutput = new OutputSpace(store, owner, "child-ipc-cancel");
      const child = new EventEmitter();
      const parent = new EventEmitter();
      const childMock = Object.assign(child, {
        connected: true,
        send(message: unknown) {
          queueMicrotask(() => parent.emit("message", message));
          return true;
        },
      });
      const port: Port = {
        send(message: Request) {
          queueMicrotask(() => child.emit("message", message));
        },
        on(event, listener) {
          parent.on(event, listener);
        },
        off(event, listener) {
          parent.off(event, listener);
        },
      };
      const server = new ContextServer({
        child: childMock as unknown as ConstructorParameters<
          typeof ContextServer
        >[0]["child"],
        store,
        owner,
        output: sharedOutput,
        appCid: bundleCid,
        fatal: () => {},
      });
      const client = createContext(port);
      try {
        await client.context.beginOpenSession(bundleCid);
        await client.context.cancelOpenSession();

        await expect(
          client.context.deriveBundle(bundleCid, {}),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof IpabAbiError && err.code === "OPERATION_ABORTED",
        );
      } finally {
        client.close();
        await server.close();
      }
    });
  },
);
